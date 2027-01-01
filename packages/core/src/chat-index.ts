import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { HistoryMessage } from "@mizar/sdk";

import {
  isDelegationOrTeamMessageText,
  isSystemReminderText,
  stripLeadingSilentContextBlocks,
} from "./delegation.js";

export const LIFELINE_DB_SCHEMA_VERSION = 3;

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

export type DurableQueueStatus = "pending" | "running" | "unknown" | "failed";

export interface DurableQueuedMessage {
  id: string;
  lifelineKey: string;
  engine: string;
  botId: string;
  botUuid?: string;
  channelId: string;
  conversationId: string;
  userId?: string;
  userName?: string;
  text: string;
  metadata?: Record<string, unknown>;
  request: Record<string, unknown>;
  status: DurableQueueStatus;
  error?: string;
  createdAtMs: number;
  startedAtMs?: number;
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

const CHAT_INDEX_SCHEMA_SQL = `
      CREATE TABLE IF NOT EXISTS indexed_sessions (
        lifeline_key TEXT NOT NULL,
        engine TEXT NOT NULL,
        session_id TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        sealed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (lifeline_key, engine, session_id)
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lifeline_key TEXT NOT NULL,
        engine TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        source TEXT,
        content TEXT NOT NULL,
        UNIQUE(lifeline_key, engine, session_id, seq)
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
        engine TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        bot_uuid TEXT,
        channel_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        user_id TEXT,
        user_name TEXT,
        text TEXT NOT NULL,
        metadata_json TEXT,
        request_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pending_queue_lifeline_created
        ON pending_queue(lifeline_key, created_at);
      CREATE INDEX IF NOT EXISTS idx_pending_queue_status
        ON pending_queue(status, created_at);
`;

const CHAT_INDEX_TABLES = ["indexed_sessions", "chat_messages", "chat_messages_fts", "pending_queue"];

export function initializeChatIndexSchema(db: DatabaseSync): void {
  db.exec(CHAT_INDEX_SCHEMA_SQL);
}

export function validateChatIndexSchema(db: DatabaseSync): void {
  const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
  if (version !== LIFELINE_DB_SCHEMA_VERSION) {
    throw new Error(`Lifeline database schema version ${version} is incompatible with supported version ${LIFELINE_DB_SCHEMA_VERSION}; refusing to modify existing data`);
  }
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const have = new Set(rows.map((r) => r.name));
  for (const table of CHAT_INDEX_TABLES) {
    if (!have.has(table)) {
      throw new Error(`Lifeline database is missing required table ${table} for schema version ${LIFELINE_DB_SCHEMA_VERSION}; refusing to modify existing data`);
    }
  }
}

export class ChatIndexStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  readonly dbPath: string;

  constructor(dbPath: string, sharedDb?: DatabaseSync) {
    this.dbPath = dbPath;
    if (sharedDb) {
      validateChatIndexSchema(sharedDb);
      this.db = sharedDb;
      this.ownsDb = false;
      return;
    }
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    try {
      const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
      const objects = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      if (version === 0 && objects.length === 0) {
        db.exec("BEGIN IMMEDIATE");
        try {
          initializeChatIndexSchema(db);
          db.exec(`PRAGMA user_version = ${LIFELINE_DB_SCHEMA_VERSION};`);
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      } else {
        validateChatIndexSchema(db);
      }
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA synchronous = NORMAL;");
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
    this.db = db;
    this.ownsDb = true;
  }

  close(): void {
    if (!this.ownsDb) return;
    try {
      this.db.close();
    } catch {
      // Ignore double-close.
    }
  }

  isSessionSealed(lifelineKey: string, engine: string, sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT sealed FROM indexed_sessions WHERE lifeline_key = ? AND engine = ? AND session_id = ?")
      .get(lifelineKey, engine, sessionId) as { sealed?: number } | undefined;
    return row?.sealed === 1;
  }

  getIndexedLastSeq(lifelineKey: string, engine: string, sessionId: string): number {
    const row = this.db
      .prepare("SELECT last_seq FROM indexed_sessions WHERE lifeline_key = ? AND engine = ? AND session_id = ?")
      .get(lifelineKey, engine, sessionId) as { last_seq?: number } | undefined;
    return typeof row?.last_seq === "number" ? row.last_seq : 0;
  }

  syncSessionMessages(opts: {
    lifelineKey: string;
    engine: string;
    partNumber: number;
    sessionId: string;
    messages: HistoryMessage[];
    lastSeq?: number;
    sealed?: boolean;
  }): number {
    const prevSeq = this.getIndexedLastSeq(opts.lifelineKey, opts.engine, opts.sessionId);
    let maxSeq = Math.max(prevSeq, opts.lastSeq ?? 0);
    let inserted = 0;

    const upsertMsg = this.db.prepare(`
      INSERT OR IGNORE INTO chat_messages
        (lifeline_key, engine, part_number, session_id, seq, ts, role, source, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const upsertMeta = this.db.prepare(`
      INSERT INTO indexed_sessions
        (lifeline_key, engine, session_id, part_number, last_seq, sealed, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lifeline_key, engine, session_id) DO UPDATE SET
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
          opts.engine,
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
        opts.lifelineKey,
        opts.engine,
        opts.sessionId,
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
        LEFT JOIN chat_messages m
          ON m.lifeline_key = s.lifeline_key
          AND m.engine = s.engine
          AND m.session_id = s.session_id
        WHERE s.lifeline_key = ?
        GROUP BY s.lifeline_key, s.engine, s.session_id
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

  enqueuePending(item: DurableQueuedMessage): void {
    const existing = this.db
      .prepare("SELECT lifeline_key FROM pending_queue WHERE id = ?")
      .get(item.id) as { lifeline_key?: string } | undefined;
    if (existing && existing.lifeline_key !== item.lifelineKey) {
      throw new Error(
        `Pending message id "${item.id}" already belongs to lifeline "${String(existing.lifeline_key)}"`,
      );
    }
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO pending_queue
          (id, lifeline_key, engine, bot_id, bot_uuid, channel_id, conversation_id, user_id, user_name, text, metadata_json, request_json, status, error, created_at, started_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?)
      `)
      .run(
        item.id,
        item.lifelineKey,
        item.engine,
        item.botId,
        item.botUuid ?? null,
        item.channelId,
        item.conversationId,
        item.userId ?? null,
        item.userName ?? null,
        item.text,
        item.metadata ? JSON.stringify(item.metadata) : null,
        JSON.stringify(item.request),
        item.createdAtMs,
        now,
      );
  }

  private hydrateQueueRow(r: Record<string, unknown>): DurableQueuedMessage {
    const statusRaw = String(r.status ?? "pending");
    const status: DurableQueueStatus =
      statusRaw === "running" || statusRaw === "unknown" || statusRaw === "failed"
        ? statusRaw
        : "pending";
    let request: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(r.request_json ?? "{}"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        request = parsed as Record<string, unknown>;
      }
    } catch {
      request = {};
    }
    let metadata: Record<string, unknown> | undefined;
    if (typeof r.metadata_json === "string" && r.metadata_json) {
      try {
        const parsed = JSON.parse(r.metadata_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = undefined;
      }
    }
    return {
      id: String(r.id),
      lifelineKey: String(r.lifeline_key),
      engine: String(r.engine),
      botId: String(r.bot_id),
      ...(typeof r.bot_uuid === "string" && r.bot_uuid ? { botUuid: r.bot_uuid } : {}),
      channelId: String(r.channel_id),
      conversationId: String(r.conversation_id),
      ...(typeof r.user_id === "string" && r.user_id ? { userId: r.user_id } : {}),
      ...(typeof r.user_name === "string" && r.user_name ? { userName: r.user_name } : {}),
      text: String(r.text),
      ...(metadata ? { metadata } : {}),
      request,
      status,
      ...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
      createdAtMs: Number(r.created_at ?? 0),
      ...(typeof r.started_at === "number" ? { startedAtMs: r.started_at } : {}),
    };
  }

  listQueueRecords(lifelineKey?: string): DurableQueuedMessage[] {
    const rows = (
      lifelineKey
        ? this.db
            .prepare(
              "SELECT * FROM pending_queue WHERE lifeline_key = ? ORDER BY rowid ASC",
            )
            .all(lifelineKey)
        : this.db
            .prepare("SELECT * FROM pending_queue ORDER BY rowid ASC")
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateQueueRow(r));
  }

  listPending(lifelineKey?: string): DurableQueuedMessage[] {
    return this.listQueueRecords(lifelineKey).filter((r) => r.status === "pending");
  }

  claimPending(id: string, lifelineKey: string): boolean {
    const now = Date.now();
    const res = this.db
      .prepare(
        "UPDATE pending_queue SET status = 'running', started_at = ?, updated_at = ? WHERE id = ? AND lifeline_key = ? AND status = 'pending'",
      )
      .run(now, now, id, lifelineKey);
    return Number(res.changes ?? 0) > 0;
  }

  completePending(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM pending_queue WHERE id = ? AND status = 'running'")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  releasePending(id: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE pending_queue SET status = 'pending', started_at = NULL, updated_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(Date.now(), id);
    return Number(res.changes ?? 0) > 0;
  }

  markPendingFailed(id: string, error: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE pending_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'unknown', 'running')",
      )
      .run(error.slice(0, 1_000), Date.now(), id);
    return Number(res.changes ?? 0) > 0;
  }

  markInterruptedPending(error: string): number {
    const res = this.db
      .prepare(
        "UPDATE pending_queue SET status = 'unknown', error = ?, updated_at = ? WHERE status = 'running'",
      )
      .run(error, Date.now());
    return Number(res.changes ?? 0);
  }

  markPendingUnknown(id: string, error: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE pending_queue SET status = 'unknown', error = ?, updated_at = ? WHERE id = ? AND status = 'running'",
      )
      .run(error.slice(0, 1_000), Date.now(), id);
    return Number(res.changes ?? 0) > 0;
  }

  removePending(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM pending_queue WHERE id = ? AND status = 'pending'")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  removePendingBatch(lifelineKey: string, ids: readonly string[]): boolean {
    if (ids.length === 0) return true;
    const stmt = this.db.prepare(
      "DELETE FROM pending_queue WHERE lifeline_key = ? AND id = ? AND status = 'pending'",
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of ids) {
        const res = stmt.run(lifelineKey, id);
        if (Number(res.changes ?? 0) !== 1) {
          this.db.exec("ROLLBACK");
          return false;
        }
      }
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  clearPendingForLifeline(lifelineKey: string): number {
    const res = this.db
      .prepare("DELETE FROM pending_queue WHERE lifeline_key = ? AND status = 'pending'")
      .run(lifelineKey);
    return Number(res.changes ?? 0);
  }

  countMessages(lifelineKey: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE lifeline_key = ?")
      .get(lifelineKey) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }

  listLifelineKeys(prefix?: string): string[] {
    const rows = (
      prefix
        ? this.db
            .prepare("SELECT DISTINCT lifeline_key FROM indexed_sessions WHERE lifeline_key LIKE ? ORDER BY lifeline_key")
            .all(`${prefix}%`)
        : this.db
            .prepare("SELECT DISTINCT lifeline_key FROM indexed_sessions ORDER BY lifeline_key")
            .all()
    ) as Array<{ lifeline_key: string }>;
    return rows.map((r) => r.lifeline_key);
  }

  getBotLastActiveTs(botId: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(ts) AS max_ts FROM chat_messages
         WHERE lifeline_key = ? OR lifeline_key LIKE ? OR lifeline_key LIKE ?`,
      )
      .get(`dm:${botId}`, `%:${botId}`, `task:${botId}:%`) as { max_ts: number | null } | undefined;
    return Number(row?.max_ts ?? 0);
  }
}
