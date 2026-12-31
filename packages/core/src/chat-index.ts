import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { HistoryMessage } from "@mizar/sdk";

import {
  isDelegationOrTeamMessageText,
  isSystemReminderText,
  stripLeadingSilentContextBlocks,
} from "./delegation.js";

export interface ChatIndexSearchResult {
  lifelineKey: string;
  partNumber: number;
  sessionId: string;
  seq: number;
  ts: number;
  role: string;
  source: string | null;
  content: string;
}

export interface ChatIndexPartSummary {
  partNumber: number;
  sessionId: string;
  messageCount: number;
  firstTs: number | null;
  lastTs: number | null;
  sealed: boolean;
}

export interface DurableQueuedMessage {
  id: string;
  lifelineKey: string;
  channelId: string;
  conversationId: string;
  userId?: string;
  userName?: string;
  text: string;
  metadata?: Record<string, unknown>;
  createdAtMs: number;
}

const IGNORED_NOTICE_SOURCES = new Set([
  "memory-snapshot",
  "handoff",
  "environment_context",
]);

function extractIndexableText(msg: HistoryMessage): string {
  if (typeof msg.content === "string" && msg.content.trim()) {
    return msg.content.trim();
  }
  const chunks: string[] = [];
  if (Array.isArray(msg.blocks)) {
    for (const raw of msg.blocks) {
      if (!raw || typeof raw !== "object") continue;
      const b = raw as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        chunks.push(b.text.trim());
      } else if (
        (b.type === "tool-call" || b.type === "tool_use" || b.type === "toolCall") &&
        typeof b.name === "string"
      ) {
        const argStr =
          typeof b.arguments === "string"
            ? b.arguments
            : b.input !== undefined
              ? JSON.stringify(b.input)
              : "";
        chunks.push(`[tool:${b.name}] ${argStr.slice(0, 400)}`);
      }
    }
  }
  if (typeof msg.text === "string" && msg.text.trim()) {
    chunks.push(msg.text.trim());
  }
  return chunks.join("\n").trim();
}

function escapeFtsPhrase(raw: string): string {
  return `"${raw.replaceAll('"', '""')}"`;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export class ChatIndexStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  readonly dbPath: string;

  constructor(dbPath: string, sharedDb?: DatabaseSync) {
    this.dbPath = dbPath;
    if (sharedDb) {
      this.db = sharedDb;
      this.ownsDb = false;
    } else {
      if (dbPath !== ":memory:") {
        mkdirSync(path.dirname(dbPath), { recursive: true });
      }
      this.db = new DatabaseSync(dbPath);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.ownsDb = true;
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS indexed_sessions (
        session_id TEXT PRIMARY KEY,
        lifeline_key TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        sealed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lifeline_key TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        source TEXT,
        content TEXT NOT NULL,
        UNIQUE(session_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_lifeline_part_seq
        ON chat_messages(lifeline_key, part_number, seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS chat_messages_fts USING fts5(
        content,
        content='chat_messages',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS chat_messages_ai AFTER INSERT ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS chat_messages_ad AFTER DELETE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES('delete', old.id, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS chat_messages_au AFTER UPDATE ON chat_messages BEGIN
        INSERT INTO chat_messages_fts(chat_messages_fts, rowid, content) VALUES('delete', old.id, old.content);
        INSERT INTO chat_messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TABLE IF NOT EXISTS pending_queue (
        id TEXT PRIMARY KEY,
        lifeline_key TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_id TEXT,
        user_name TEXT,
        text TEXT NOT NULL,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pending_queue_lifeline_created
        ON pending_queue(lifeline_key, created_at);
    `);
  }

  close(): void {
    if (!this.ownsDb) return;
    try {
      this.db.close();
    } catch {
      // Ignore double-close.
    }
  }

  isSessionSealed(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT sealed FROM indexed_sessions WHERE session_id = ?")
      .get(sessionId) as { sealed?: number } | undefined;
    return row?.sealed === 1;
  }

  getIndexedLastSeq(sessionId: string): number {
    const row = this.db
      .prepare("SELECT last_seq FROM indexed_sessions WHERE session_id = ?")
      .get(sessionId) as { last_seq?: number } | undefined;
    return typeof row?.last_seq === "number" ? row.last_seq : 0;
  }

  syncSessionMessages(opts: {
    lifelineKey: string;
    partNumber: number;
    sessionId: string;
    messages: HistoryMessage[];
    lastSeq?: number;
    sealed?: boolean;
  }): number {
    const prevSeq = this.getIndexedLastSeq(opts.sessionId);
    let maxSeq = Math.max(prevSeq, opts.lastSeq ?? 0);
    let inserted = 0;

    const upsertMsg = this.db.prepare(`
      INSERT OR IGNORE INTO chat_messages
        (lifeline_key, part_number, session_id, seq, ts, role, source, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const upsertMeta = this.db.prepare(`
      INSERT INTO indexed_sessions
        (session_id, lifeline_key, part_number, last_seq, sealed, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        lifeline_key = excluded.lifeline_key,
        part_number = excluded.part_number,
        last_seq = MAX(indexed_sessions.last_seq, excluded.last_seq),
        sealed = MAX(indexed_sessions.sealed, excluded.sealed),
        updated_at = excluded.updated_at
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const msg of opts.messages) {
        if (!msg || typeof msg !== "object") continue;
        const seq = typeof msg.seq === "number" ? msg.seq : 0;
        if (seq > maxSeq) maxSeq = seq;
        if (seq <= prevSeq) continue;

        const metaObj =
          msg.metadata && typeof msg.metadata === "object"
            ? (msg.metadata as Record<string, unknown>)
            : null;
        const rawSource = typeof msg.source === "string" ? msg.source : null;
        let source =
          rawSource && rawSource !== "user"
            ? rawSource
            : typeof metaObj?.source === "string"
              ? metaObj.source
              : rawSource;
        if (source && IGNORED_NOTICE_SOURCES.has(source)) continue;

        const rawText = extractIndexableText(msg);
        if (!rawText) continue;
        if (
          rawText.startsWith("<environment_context>") &&
          rawText.endsWith("</environment_context>")
        ) {
          continue;
        }

        const role = String(msg.role ?? "assistant");
        // Cold Agy session/load replays lose message metadata/source; infer reminder source
        // so listHistory() preserves delegation/team reminders while keeping skill-catalog hidden.
        if (role === "user" && (!source || source === "user")) {
          const effective = stripLeadingSilentContextBlocks(rawText);
          if (effective && !effective.includes("<available_skills>")) {
            if (isDelegationOrTeamMessageText(effective)) {
              source = "delegation";
            } else if (isSystemReminderText(effective)) {
              source = "peer";
            }
          }
        }
        const ts = typeof msg.ts === "number" ? msg.ts : Date.now();
        const clipped =
          rawText.length > 8_000 ? `${rawText.slice(0, 8_000)}…` : rawText;

        const res = upsertMsg.run(
          opts.lifelineKey,
          opts.partNumber,
          opts.sessionId,
          seq,
          ts,
          role,
          source,
          clipped,
        );
        if (Number(res.changes ?? 0) > 0) inserted++;
      }

      upsertMeta.run(
        opts.sessionId,
        opts.lifelineKey,
        opts.partNumber,
        maxSeq,
        opts.sealed ? 1 : 0,
        Date.now(),
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return inserted;
  }

  getPartSummaries(lifelineKey: string): ChatIndexPartSummary[] {
    const rows = this.db
      .prepare(`
        SELECT
          s.part_number AS partNumber,
          s.session_id AS sessionId,
          s.sealed AS sealed,
          COUNT(m.id) AS messageCount,
          MIN(m.ts) AS firstTs,
          MAX(m.ts) AS lastTs
        FROM indexed_sessions s
        LEFT JOIN chat_messages m ON m.session_id = s.session_id
        WHERE s.lifeline_key = ?
        GROUP BY s.session_id
        ORDER BY s.part_number ASC
      `)
      .all(lifelineKey) as Array<{
      partNumber: number;
      sessionId: string;
      sealed: number;
      messageCount: number;
      firstTs: number | null;
      lastTs: number | null;
    }>;

    return rows.map((r) => ({
      partNumber: r.partNumber,
      sessionId: r.sessionId,
      messageCount: r.messageCount,
      firstTs: r.firstTs ?? null,
      lastTs: r.lastTs ?? null,
      sealed: r.sealed === 1,
    }));
  }

  search(opts: {
    lifelineKey: string;
    query: string;
    partNumber?: number;
    role?: string;
    limit?: number;
  }): ChatIndexSearchResult[] {
    const cleanQuery = opts.query.trim();
    if (!cleanQuery) return [];
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
    const terms = cleanQuery.split(/\s+/).filter(Boolean);
    const canUseTrigram = terms.length > 0 && terms.every((t) => [...t].length >= 3);

    const extraClauses: string[] = [];
    const extraParams: Array<string | number> = [];
    if (typeof opts.partNumber === "number" && Number.isFinite(opts.partNumber)) {
      extraClauses.push("m.part_number = ?");
      extraParams.push(opts.partNumber);
    }
    if (opts.role && opts.role !== "all") {
      extraClauses.push("m.role = ?");
      extraParams.push(opts.role);
    }
    const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(" AND ")}` : "";

    if (canUseTrigram) {
      const ftsQuery = terms.map(escapeFtsPhrase).join(" AND ");
      try {
        const rows = this.db
          .prepare(`
            SELECT
              m.lifeline_key AS lifelineKey,
              m.part_number AS partNumber,
              m.session_id AS sessionId,
              m.seq AS seq,
              m.ts AS ts,
              m.role AS role,
              m.source AS source,
              m.content AS content
            FROM chat_messages_fts f
            JOIN chat_messages m ON m.id = f.rowid
            WHERE chat_messages_fts MATCH ?
              AND m.lifeline_key = ?${extraSql}
            ORDER BY m.part_number DESC, m.seq DESC
            LIMIT ?
          `)
          .all(ftsQuery, opts.lifelineKey, ...extraParams, limit) as unknown as ChatIndexSearchResult[];
        if (rows.length > 0) return rows;
      } catch {
        // Fall through to LIKE scan for special punctuation queries.
      }
    }

    const likeClauses = terms.map(() => "LOWER(m.content) LIKE LOWER(?) ESCAPE '\\'");
    const likeParams = terms.map((t) => `%${escapeLikePattern(t)}%`);
    const rows = this.db
      .prepare(`
        SELECT
          m.lifeline_key AS lifelineKey,
          m.part_number AS partNumber,
          m.session_id AS sessionId,
          m.seq AS seq,
          m.ts AS ts,
          m.role AS role,
          m.source AS source,
          m.content AS content
        FROM chat_messages m
        WHERE m.lifeline_key = ?
          AND ${likeClauses.join(" AND ")}${extraSql}
        ORDER BY m.part_number DESC, m.seq DESC
        LIMIT ?
      `)
      .all(opts.lifelineKey, ...likeParams, ...extraParams, limit) as unknown as ChatIndexSearchResult[];
    return rows;
  }

  browse(opts: {
    lifelineKey: string;
    partNumber?: number;
    beforeSeq?: number;
    limit?: number;
  }): ChatIndexSearchResult[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 60);
    const clauses: string[] = ["lifeline_key = ?"];
    const params: Array<string | number> = [opts.lifelineKey];

    if (typeof opts.partNumber === "number" && Number.isFinite(opts.partNumber)) {
      clauses.push("part_number = ?");
      params.push(opts.partNumber);
    }
    if (typeof opts.beforeSeq === "number" && Number.isFinite(opts.beforeSeq)) {
      clauses.push("seq < ?");
      params.push(opts.beforeSeq);
    }

    const rows = this.db
      .prepare(`
        SELECT
          lifeline_key AS lifelineKey,
          part_number AS partNumber,
          session_id AS sessionId,
          seq AS seq,
          ts AS ts,
          role AS role,
          source AS source,
          content AS content
        FROM chat_messages
        WHERE ${clauses.join(" AND ")}
        ORDER BY part_number DESC, seq DESC
        LIMIT ?
      `)
      .all(...params, limit) as unknown as ChatIndexSearchResult[];

    return rows.reverse();
  }

  /**
   * Returns full chronological conversation history for a lifeline (active Part or all Parts)
   * without the 60-message search cap of `browse()`.
   */
  listHistory(opts: {
    lifelineKey: string;
    partNumber?: number;
    limit?: number;
  }): ChatIndexSearchResult[] {
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
    const clauses: string[] = [
      "lifeline_key = ?",
      "(source IS NULL OR source NOT IN ('memory-snapshot', 'memory-delta', 'memory-recall', 'environment_context', 'skill-catalog', 'working-state', 'outbox-context', 'bot-note'))",
      "role IN ('user', 'assistant')",
      "(source IN ('delegation', 'team', 'peer') OR content NOT LIKE '<system-reminder>%')",
      "content NOT LIKE '<environment_context>%'",
    ];
    const params: Array<string | number> = [opts.lifelineKey];

    if (typeof opts.partNumber === "number" && Number.isFinite(opts.partNumber)) {
      clauses.push("part_number = ?");
      params.push(opts.partNumber);
    }

    const rows = this.db
      .prepare(`
        SELECT
          lifeline_key AS lifelineKey,
          part_number AS partNumber,
          session_id AS sessionId,
          seq AS seq,
          ts AS ts,
          role AS role,
          source AS source,
          content AS content
        FROM chat_messages
        WHERE ${clauses.join(" AND ")}
        ORDER BY part_number DESC, seq DESC
        LIMIT ?
      `)
      .all(...params, limit) as unknown as ChatIndexSearchResult[];

    return rows.reverse();
  }

  /** Expands verbatim messages around a `[Part N #seq]` anchor */
  around(opts: {
    lifelineKey: string;
    partNumber: number;
    seq: number;
    radius?: number;
  }): ChatIndexSearchResult[] {
    const radius = Math.min(Math.max(opts.radius ?? 5, 1), 25);
    const minSeq = Math.max(0, opts.seq - radius);
    const maxSeq = opts.seq + radius;
    return this.db
      .prepare(`
        SELECT
          lifeline_key AS lifelineKey,
          part_number AS partNumber,
          session_id AS sessionId,
          seq AS seq,
          ts AS ts,
          role AS role,
          source AS source,
          content AS content
        FROM chat_messages
        WHERE lifeline_key = ?
          AND part_number = ?
          AND seq BETWEEN ? AND ?
        ORDER BY seq ASC
      `)
      .all(opts.lifelineKey, opts.partNumber, minSeq, maxSeq) as unknown as ChatIndexSearchResult[];
  }

  // ---- Durable per-lifeline pending queue ----

  enqueuePending(item: DurableQueuedMessage): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO pending_queue
          (id, lifeline_key, channel_id, conversation_id, user_id, user_name, text, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        item.id,
        item.lifelineKey,
        item.channelId,
        item.conversationId,
        item.userId ?? null,
        item.userName ?? null,
        item.text,
        item.metadata ? JSON.stringify(item.metadata) : null,
        item.createdAtMs,
      );
  }

  listPending(lifelineKey?: string): DurableQueuedMessage[] {
    const rows = (
      lifelineKey
        ? this.db
            .prepare(
              "SELECT * FROM pending_queue WHERE lifeline_key = ? ORDER BY created_at ASC",
            )
            .all(lifelineKey)
        : this.db
            .prepare("SELECT * FROM pending_queue ORDER BY created_at ASC")
            .all()
    ) as Array<{
      id: string;
      lifeline_key: string;
      channel_id: string;
      conversation_id: string;
      user_id: string | null;
      user_name: string | null;
      text: string;
      metadata_json: string | null;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      lifelineKey: r.lifeline_key,
      channelId: r.channel_id,
      conversationId: r.conversation_id,
      ...(r.user_id ? { userId: r.user_id } : {}),
      ...(r.user_name ? { userName: r.user_name } : {}),
      text: r.text,
      ...(r.metadata_json
        ? { metadata: JSON.parse(r.metadata_json) as Record<string, unknown> }
        : {}),
      createdAtMs: r.created_at,
    }));
  }

  removePending(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM pending_queue WHERE id = ?")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  clearPendingForLifeline(lifelineKey: string): number {
    const res = this.db
      .prepare("DELETE FROM pending_queue WHERE lifeline_key = ?")
      .run(lifelineKey);
    return Number(res.changes ?? 0);
  }

  getBotLastActiveTs(botId: string): number {
    try {
      const row = this.db
        .prepare(
          `SELECT MAX(ts) AS max_ts FROM chat_messages
           WHERE lifeline_key = ? OR lifeline_key LIKE ?`,
        )
        .get(`dm:${botId}`, `%:${botId}`) as { max_ts: number | null } | undefined;
      return Number(row?.max_ts ?? 0);
    } catch {
      return 0;
    }
  }
}
