import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GroupMemory } from "./group-memory/store.js";

import {
  canonicalizeRoomId,
  type MemoryEntry,
  type MemoryScope,
  type MemoryStore,
} from "./memory.js";

export interface IndexedMemoryRow {
  id: string;
  scope: MemoryScope;
  targetId: string;
  topic: string;
  text: string;
  tags: string;
  pinned: boolean;
  untilMs: number | null;
  source: string;
  actor: string;
  addedAt: string;
  versionSeq: number;
  hitCount: number;
  lastRecalledAt: number | null;
  active: boolean;
}

export interface MemoryRecallHit extends IndexedMemoryRow {
  score: number;
}

export interface MemoryDeltaChange {
  id: string;
  action: "upsert" | "retire";
  scope: MemoryScope;
  targetId: string;
  topic: string;
  text: string;
  versionSeq: number;
}

export interface RetiredMemoryRow {
  id: string;
  scope: MemoryScope;
  targetId: string;
  topic: string;
  text: string;
  reason: string;
  retiredBy: string;
  retiredAtMs: number;
}

function entryHashId(scope: string, targetId: string, topic: string, text: string): string {
  return createHash("sha256")
    .update(`${scope}\0${targetId}\0${topic}\0${text.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 12);
}

function parseUntilMs(raw?: string): number | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? Date.parse(`${trimmed}T23:59:59.999Z`)
    : Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Extracts normalized search tokens supporting BOTH Latin/numeric words
 * AND CJK 2-character bigrams (solving SQLite trigram's 2-char Chinese blind spot).
 */
function tokenizeForBm25(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];

  // Latin words & numbers (length >= 2)
  const latin = lower.match(/[a-z0-9_./-]{2,}/g);
  if (latin) {
    for (const w of latin) tokens.push(w);
  }

  // CJK contiguous runs -> bigrams (+ single char fallback for 1-char runs)
  const cjkRuns = lower.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      if (chars.length === 1) {
        tokens.push(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          tokens.push(`${chars[i]!}${chars[i + 1]!}`);
        }
      }
    }
  }
  return tokens;
}

function scoreBm25(
  queryTokens: string[],
  docs: Array<{ row: IndexedMemoryRow; tokens: string[] }>,
): MemoryRecallHit[] {
  if (queryTokens.length === 0 || docs.length === 0) return [];
  const N = docs.length;
  const uniqueQuery = Array.from(new Set(queryTokens));
  const avgdl =
    docs.reduce((sum, d) => sum + d.tokens.length, 0) / Math.max(N, 1);
  const df = new Map<string, number>();

  for (const d of docs) {
    const seen = new Set(d.tokens);
    for (const qt of uniqueQuery) {
      if (seen.has(qt)) df.set(qt, (df.get(qt) ?? 0) + 1);
    }
  }

  const k1 = 1.2;
  const b = 0.75;
  const hits: MemoryRecallHit[] = [];

  for (const d of docs) {
    const tf = new Map<string, number>();
    for (const t of d.tokens) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    let score = 0;
    const dl = d.tokens.length || 1;
    for (const qt of uniqueQuery) {
      const freq = tf.get(qt) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.max(
        0.5,
        Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)),
      );
      const num = freq * (k1 + 1);
      const den = freq + k1 * (1 - b + (b * dl) / Math.max(avgdl, 1));
      score += idf * (num / den);
    }
    if (score > 0) {
      // Gentle boost for pinned entries and proven high-hit entries
      const pinBoost = d.row.pinned ? 1.15 : 1.0;
      const hitBoost = 1 + Math.min(d.row.hitCount, 10) * 0.02;
      hits.push({ ...d.row, score: score * pinBoost * hitBoost });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  return hits;
}

/**
 * Layer 2 Memory Engine (SQLite Intelligence & Index Layer) paired with Layer 1 Markdown (`MemoryStore`).
 *
 * Exploits SQLite capabilities that flat Markdown cannot do cleanly:
 * - Atomic monotonic `version_seq` for cross-channel / mid-part incremental `<memory_delta>` injection
 *   without breaking frozen KV-cache prefixes
 * - FTS5 + CJK bigram BM25 turn-start auto-recall over topic files (with per-session dedup)
 * - TTL expiration (`until_ms`), pin flags, recall frequency (`hit_count`), soft-retire archive
 * - Durable `memory_review_cursors` tracking which Lifeline seqs were already reviewed while idle
 */
export class MemoryIndexStore {
  private readonly db: DatabaseSync;
  readonly groups: GroupMemory;
  readonly dbPath: string;
  private cachedVersionSeqVal: number | null = null;
  private cachedTopicCount: number | null = null;
  private readonly sessionCursorCache = new Map<string, number>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -16000;");
    this.initSchema();
    this.groups = new GroupMemory(this.db);
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_seq (
        name TEXT PRIMARY KEY,
        val INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        until_ms INTEGER,
        source TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        added_at TEXT NOT NULL DEFAULT '',
        version_seq INTEGER NOT NULL,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_recalled_at INTEGER,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_entries_scope
        ON memory_entries(scope, target_id, topic, active);
      CREATE INDEX IF NOT EXISTS idx_memory_entries_version
        ON memory_entries(version_seq);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        entry_id UNINDEXED,
        topic,
        text,
        tokenize='unicode61'
      );

      CREATE TABLE IF NOT EXISTS memory_deltas (
        version_seq INTEGER PRIMARY KEY,
        entry_id TEXT NOT NULL,
        action TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_session_cursors (
        session_id TEXT PRIMARY KEY,
        last_version_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_session_recalled (
        session_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        recalled_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, entry_id)
      );
    `);
    try {
      this.db.exec("ALTER TABLE memory_entries ADD COLUMN tags TEXT NOT NULL DEFAULT ''");
    } catch {
      // Column already exists on upgraded databases.
    }
    this.db.exec(`

      CREATE TABLE IF NOT EXISTS memory_retired (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        retired_by TEXT NOT NULL DEFAULT '',
        retired_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_review_cursors (
        lifeline_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
  }

  private invalidateMemoryCaches(): void {
    this.cachedTopicCount = null;
  }

  private nextVersionSeq(): number {
    const next = this.currentVersionSeq() + 1;
    this.db
      .prepare(
        "INSERT INTO memory_seq(name, val) VALUES('version', ?) ON CONFLICT(name) DO UPDATE SET val = excluded.val",
      )
      .run(next);
    this.cachedVersionSeqVal = next;
    this.invalidateMemoryCaches();
    return next;
  }

  currentVersionSeq(): number {
    if (this.cachedVersionSeqVal !== null) return this.cachedVersionSeqVal;
    const row = this.db
      .prepare("SELECT val FROM memory_seq WHERE name = 'version'")
      .get() as { val?: number } | undefined;
    this.cachedVersionSeqVal = row?.val ?? 0;
    return this.cachedVersionSeqVal;
  }

  hasTopicEntries(): boolean {
    if (this.cachedTopicCount === null) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1 AND topic != ''")
        .get() as { c?: number } | undefined;
      this.cachedTopicCount = row?.c ?? 0;
    }
    return this.cachedTopicCount > 0;
  }

  /**
   * Synchronizes Layer 1 Markdown files from `MemoryStore` into Layer 2 SQLite.
   * Safe to run on startup or after manual Markdown edits; preserves `hit_count` and `last_recalled_at`.
   */
  syncFromMarkdown(
    store: MemoryStore,
    opts?: { recordDeltas?: boolean },
  ): { upserted: number; retired: number } {
    const kb = store.getKnowledgeBase([], [], []);
    const recordDeltas = opts?.recordDeltas ?? false;
    const now = Date.now();
    const seenIds = new Set<string>();

    let upserted = 0;
    let retired = 0;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingRows = this.db
        .prepare("SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, active FROM memory_entries WHERE active = 1")
        .all() as Array<{
        id: string;
        scope: MemoryScope;
        target_id: string;
        topic: string;
        text: string;
        tags: string;
        pinned: number;
        until_ms: number | null;
        active: number;
      }>;
      const existingById = new Map(existingRows.map((r) => [r.id, r]));

      for (const item of kb.entries) {
        const rawTargetId = item.targetId ?? "";
        const targetId =
          item.scope === "room" && rawTargetId
            ? canonicalizeRoomId(rawTargetId)
            : rawTargetId;
        const topic = item.topic ?? "";
        const tags = (item.meta.tags ?? "").trim();
        const id =
          item.meta.id?.trim() ||
          entryHashId(item.scope, targetId, topic, item.text);
        seenIds.add(id);

        const pinned =
          item.meta.pinned === "true" ||
          item.meta.pinned === "user" ||
          item.meta.pinned === "1"
            ? 1
            : 0;
        const untilMs = parseUntilMs(item.meta.until);
        const prev = existingById.get(id);

        const changed =
          !prev ||
          prev.target_id !== targetId ||
          prev.text !== item.text ||
          (prev.tags ?? "") !== tags ||
          prev.pinned !== pinned ||
          prev.until_ms !== untilMs ||
          prev.topic !== topic;

        if (!changed) continue;

        const ver = this.nextVersionSeq();
        this.db
          .prepare(
            `INSERT INTO memory_entries
               (id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, active, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
             ON CONFLICT(id) DO UPDATE SET
               target_id = excluded.target_id,
               scope = excluded.scope,
               topic = excluded.topic,
               text = excluded.text,
               tags = excluded.tags,
               pinned = excluded.pinned,
               until_ms = excluded.until_ms,
               source = excluded.source,
               actor = excluded.actor,
               added_at = excluded.added_at,
               version_seq = excluded.version_seq,
               active = 1,
               updated_at = excluded.updated_at`,
          )
          .run(
            id,
            item.scope,
            targetId,
            topic,
            item.text,
            tags,
            pinned,
            untilMs,
            item.meta.source ?? "",
            item.meta.by ?? "",
            item.meta.added ?? "",
            ver,
            now,
          );

        this.db.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(id);
        this.db
          .prepare("INSERT INTO memory_fts(entry_id, topic, text) VALUES (?, ?, ?)")
          .run(id, topic, tags ? `${item.text} ${tags.replace(/,/g, " ")}` : item.text);

        if (recordDeltas) {
          this.db
            .prepare(
              `INSERT INTO memory_deltas(version_seq, entry_id, action, scope, target_id, topic, text, created_at)
               VALUES (?, ?, 'upsert', ?, ?, ?, ?, ?)`,
            )
            .run(ver, id, item.scope, targetId, topic, item.text, now);
        }
        upserted++;
      }

      // Soft-retire entries that were removed from Markdown
      for (const prev of existingRows) {
        if (seenIds.has(prev.id)) continue;
        const ver = this.nextVersionSeq();
        this.db
          .prepare(
            "UPDATE memory_entries SET active = 0, version_seq = ?, updated_at = ? WHERE id = ?",
          )
          .run(ver, now, prev.id);
        this.db.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(prev.id);
        this.db
          .prepare(
            `INSERT INTO memory_retired(entry_id, scope, target_id, topic, text, reason, retired_by, retired_at)
             VALUES (?, ?, ?, ?, ?, 'removed', 'sync', ?)`,
          )
          .run(prev.id, prev.scope, prev.target_id, prev.topic, prev.text, now);

        if (recordDeltas) {
          this.db
            .prepare(
              `INSERT INTO memory_deltas(version_seq, entry_id, action, scope, target_id, topic, text, created_at)
               VALUES (?, ?, 'retire', ?, ?, ?, ?, ?)`,
            )
            .run(ver, prev.id, prev.scope, prev.target_id, prev.topic, prev.text, now);
        }
        retired++;
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { upserted, retired };
  }

  /** Indexes a single newly remembered entry immediately and emits a versioned delta */
  recordUpsert(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    entry: MemoryEntry;
    actor: string;
  }): IndexedMemoryRow {
    const targetId = opts.targetId ?? "";
    const topic = opts.topic ?? "";
    const tags = (opts.entry.meta.tags ?? "").trim();
    const id =
      opts.entry.meta.id?.trim() ||
      entryHashId(opts.scope, targetId, topic, opts.entry.text);
    const pinned =
      opts.entry.meta.pinned === "true" ||
      opts.entry.meta.pinned === "user" ||
      opts.entry.meta.pinned === "1"
        ? 1
        : 0;
    const untilMs = parseUntilMs(opts.entry.meta.until);
    const now = Date.now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ver = this.nextVersionSeq();
      this.db
        .prepare(
          `INSERT INTO memory_entries
             (id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET
             text = excluded.text,
             tags = excluded.tags,
             pinned = excluded.pinned,
             until_ms = excluded.until_ms,
             source = excluded.source,
             actor = excluded.actor,
             added_at = excluded.added_at,
             version_seq = excluded.version_seq,
             active = 1,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          opts.scope,
          targetId,
          topic,
          opts.entry.text,
          tags,
          pinned,
          untilMs,
          opts.entry.meta.source ?? "",
          opts.actor,
          opts.entry.meta.added ?? "",
          ver,
          now,
        );
      this.db.prepare("DELETE FROM memory_fts WHERE entry_id = ?").run(id);
      this.db
        .prepare("INSERT INTO memory_fts(entry_id, topic, text) VALUES (?, ?, ?)")
        .run(id, topic, tags ? `${opts.entry.text} ${tags.replace(/,/g, " ")}` : opts.entry.text);
      this.db
        .prepare(
          `INSERT INTO memory_deltas(version_seq, entry_id, action, scope, target_id, topic, text, created_at)
           VALUES (?, ?, 'upsert', ?, ?, ?, ?, ?)`,
        )
        .run(ver, id, opts.scope, targetId, topic, opts.entry.text, now);
      this.db.exec("COMMIT");

      return {
        id,
        scope: opts.scope,
        targetId,
        topic,
        text: opts.entry.text,
        tags,
        pinned: pinned === 1,
        untilMs,
        source: opts.entry.meta.source ?? "",
        actor: opts.actor,
        addedAt: opts.entry.meta.added ?? "",
        versionSeq: ver,
        hitCount: 0,
        lastRecalledAt: null,
        active: true,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ── Layer B: Per-Session Incremental Delta Cursor ──

  markSessionCursor(sessionId: string, versionSeq?: number): void {
    const seq = versionSeq ?? this.currentVersionSeq();
    const prev = this.sessionCursorCache.get(sessionId) ?? 0;
    if (seq <= prev && this.sessionCursorCache.has(sessionId)) return;
    this.db
      .prepare(
        `INSERT INTO memory_session_cursors(session_id, last_version_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_version_seq = MAX(memory_session_cursors.last_version_seq, excluded.last_version_seq),
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, seq, Date.now());
    this.sessionCursorCache.set(sessionId, Math.max(prev, seq));
  }

  clearSessionTracking(sessionId: string): void {
    this.sessionCursorCache.delete(sessionId);
    this.db
      .prepare("DELETE FROM memory_session_cursors WHERE session_id = ?")
      .run(sessionId);
    this.db
      .prepare("DELETE FROM memory_session_recalled WHERE session_id = ?")
      .run(sessionId);
  }

  /**
   * Returns and advances unseen core `MEMORY.md` (topic = '') deltas visible to this session,
   * so mid-Part memory edits from other channels/Bots/reviews appear cleanly at turn start
   * without invalidating the frozen KV prefix cache!
   */
  consumeSessionDeltas(opts: {
    sessionId: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
    limit?: number;
  }): MemoryDeltaChange[] {
    const latest = this.currentVersionSeq();
    let since = this.sessionCursorCache.get(opts.sessionId);
    if (since === undefined) {
      const curRow = this.db
        .prepare("SELECT last_version_seq FROM memory_session_cursors WHERE session_id = ?")
        .get(opts.sessionId) as { last_version_seq?: number } | undefined;
      since = curRow?.last_version_seq ?? 0;
      this.sessionCursorCache.set(opts.sessionId, since);
    }
    if (latest <= since) return [];

    const rows = this.db
      .prepare(
        `SELECT version_seq, entry_id, action, scope, target_id, topic, text
         FROM memory_deltas
         WHERE version_seq > ? AND topic = ''
         ORDER BY version_seq ASC
         LIMIT ?`,
      )
      .all(since, opts.limit ?? 20) as Array<{
      version_seq: number;
      entry_id: string;
      action: "upsert" | "retire";
      scope: MemoryScope;
      target_id: string;
      topic: string;
      text: string;
    }>;

    this.markSessionCursor(opts.sessionId, latest);

    return rows
      .filter((r) => {
        if (!opts.isGroup && r.scope === "team") return true;
        if (r.scope === "bot" && r.target_id === opts.botId) return true;
        if (!opts.isGroup && opts.userId && r.scope === "user" && r.target_id === opts.userId) {
          return true;
        }
        if (opts.isGroup && r.scope === "room" && canonicalizeRoomId(r.target_id) === canonicalizeRoomId(opts.roomId ?? "")) {
          return true;
        }
        return false;
      })
      .map((r) => ({
        id: r.entry_id,
        action: r.action,
        scope: r.scope,
        targetId: r.target_id,
        topic: r.topic,
        text: r.text,
        versionSeq: r.version_seq,
      }));
  }

  // ── Layer C & D: SQLite Scoped Search + CJK Bigram BM25 Auto-Recall ──

  private listVisibleActiveEntries(opts: {
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
    scope?: MemoryScope;
    topic?: string;
    topicsOnly?: boolean;
  }): IndexedMemoryRow[] {
    if (opts.topicsOnly && !this.hasTopicEntries()) {
      return [];
    }
    const now = Date.now();
    const scopeClauses: string[] = [];
    const params: Array<string | number> = [];

    const want = (s: MemoryScope) => !opts.scope || opts.scope === s;
    if (!opts.isGroup && want("team")) {
      scopeClauses.push("(scope = 'team')");
    }
    if (!opts.isGroup && opts.userId && want("user")) {
      scopeClauses.push("(scope = 'user' AND target_id = ?)");
      params.push(opts.userId);
    }
    if (want("bot")) {
      scopeClauses.push("(scope = 'bot' AND target_id = ?)");
      params.push(opts.botId);
    }
    if (opts.isGroup && opts.roomId && want("room")) {
      scopeClauses.push("(scope = 'room' AND target_id = ?)");
      params.push(canonicalizeRoomId(opts.roomId));
    }
    if (scopeClauses.length === 0) return [];

    const extra: string[] = [
      "active = 1",
      "(until_ms IS NULL OR until_ms >= ?)",
      `(${scopeClauses.join(" OR ")})`,
    ];
    const allParams: Array<string | number> = [now, ...params];

    if (opts.topic !== undefined) {
      extra.push("topic = ?");
      allParams.push(opts.topic);
    } else if (opts.topicsOnly) {
      extra.push("topic != ''");
    }

    const rows = this.db
      .prepare(
        `SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, hit_count, last_recalled_at, active
         FROM memory_entries
         WHERE ${extra.join(" AND ")}
         ORDER BY pinned DESC, updated_at DESC`,
      )
      .all(...allParams) as Array<{
      id: string;
      scope: MemoryScope;
      target_id: string;
      topic: string;
      text: string;
      tags: string;
      pinned: number;
      until_ms: number | null;
      source: string;
      actor: string;
      added_at: string;
      version_seq: number;
      hit_count: number;
      last_recalled_at: number | null;
      active: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      targetId: r.target_id,
      topic: r.topic,
      text: r.text,
      tags: r.tags ?? "",
      pinned: r.pinned === 1,
      untilMs: r.until_ms,
      source: r.source,
      actor: r.actor,
      addedAt: r.added_at,
      versionSeq: r.version_seq,
      hitCount: r.hit_count,
      lastRecalledAt: r.last_recalled_at,
      active: r.active === 1,
    }));
  }

  /**
   * Hybrid SQLite FTS5 + CJK bigram BM25 search across visible memories.
   * When `sessionId` + `dedupInSession` is set (turn-start auto-recall), skips entries
   * already auto-recalled earlier in the same Part and increments `hit_count` on matches.
   */
  searchBm25(opts: {
    query: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
    scope?: MemoryScope;
    topic?: string;
    topicsOnly?: boolean;
    sessionId?: string;
    dedupInSession?: boolean;
    limit?: number;
    minScore?: number;
  }): MemoryRecallHit[] {
    const queryTokens = tokenizeForBm25(opts.query);
    if (queryTokens.length === 0) return [];

    let candidates = this.listVisibleActiveEntries({
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup: opts.isGroup,
      scope: opts.scope,
      topic: opts.topic,
      topicsOnly: opts.topicsOnly,
    });
    if (candidates.length === 0) return [];

    if (opts.sessionId && opts.dedupInSession) {
      const recalledRows = this.db
        .prepare("SELECT entry_id FROM memory_session_recalled WHERE session_id = ?")
        .all(opts.sessionId) as Array<{ entry_id: string }>;
      const already = new Set(recalledRows.map((r) => r.entry_id));
      candidates = candidates.filter((c) => !already.has(c.id));
      if (candidates.length === 0) return [];
    }

    const docs = candidates.map((row) => ({
      row,
      // Repeat synonym tags slightly so bilingual/alias tags boost recall accuracy without external embeddings.
      tokens: tokenizeForBm25(`${row.topic} ${row.tags || ""} ${row.tags || ""} ${row.text}`),
    }));

    const minScore = opts.minScore ?? 0.5;
    const limit = Math.min(Math.max(opts.limit ?? 5, 1), 30);
    const hits = scoreBm25(queryTokens, docs)
      .filter((h) => h.score >= minScore)
      .slice(0, limit);

    if (hits.length > 0) {
      const now = Date.now();
      const bump = this.db.prepare(
        "UPDATE memory_entries SET hit_count = hit_count + 1, last_recalled_at = ? WHERE id = ?",
      );
      const markRecalled = opts.sessionId
        ? this.db.prepare(
            "INSERT OR IGNORE INTO memory_session_recalled(session_id, entry_id, recalled_at) VALUES (?, ?, ?)",
          )
        : null;
      for (const hit of hits) {
        bump.run(now, hit.id);
        markRecalled?.run(opts.sessionId!, hit.id, now);
      }
    }

    return hits;
  }

  // ── Review Cursors & Stats ──

  getReviewCursor(lifelineKey: string): { sessionId: string; lastSeq: number } | null {
    const row = this.db
      .prepare("SELECT session_id, last_seq FROM memory_review_cursors WHERE lifeline_key = ?")
      .get(lifelineKey) as { session_id: string; last_seq: number } | undefined;
    return row ? { sessionId: row.session_id, lastSeq: row.last_seq } : null;
  }

  setReviewCursor(lifelineKey: string, sessionId: string, lastSeq: number): void {
    this.db
      .prepare(
        `INSERT INTO memory_review_cursors(lifeline_key, session_id, last_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lifeline_key) DO UPDATE SET
           session_id = excluded.session_id,
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`,
      )
      .run(lifelineKey, sessionId, lastSeq, Date.now());
  }

  listActiveEntries(opts?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: MemoryScope;
    includeAll?: boolean;
    limit?: number;
  }): IndexedMemoryRow[] {
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    const now = Date.now();
    let rows: Array<{
      id: string;
      scope: MemoryScope;
      target_id: string;
      topic: string;
      text: string;
      tags?: string;
      pinned: number;
      until_ms: number | null;
      source: string;
      actor: string;
      added_at: string;
      version_seq: number;
      hit_count: number;
      last_recalled_at: number | null;
      active: number;
    }>;

    if (opts?.scopeFilter) {
      const clauses = ["active = 1", "(until_ms IS NULL OR until_ms >= ?)", "scope = ?"];
      const params: Array<string | number> = [now, opts.scopeFilter];
      if (opts.scopeFilter === "bot" && opts.botId) {
        clauses.push("target_id = ?");
        params.push(opts.botId);
      } else if (opts.scopeFilter === "room" && opts.roomId) {
        clauses.push("target_id = ?");
        params.push(canonicalizeRoomId(opts.roomId));
      }
      rows = this.db
        .prepare(
          `SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, hit_count, last_recalled_at, active
           FROM memory_entries
           WHERE ${clauses.join(" AND ")}
           ORDER BY pinned DESC, target_id ASC, topic ASC, version_seq DESC
           LIMIT ?`,
        )
        .all(...params, limit) as typeof rows;
    } else if (opts?.includeAll || (!opts?.botId && !opts?.roomId)) {
      rows = this.db
        .prepare(
          `SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, hit_count, last_recalled_at, active
           FROM memory_entries
           WHERE active = 1 AND (until_ms IS NULL OR until_ms >= ?)
           ORDER BY pinned DESC, scope ASC, topic ASC, version_seq DESC
           LIMIT ?`,
        )
        .all(now, limit) as typeof rows;
    } else {
      const clauses: string[] = ["scope IN ('team', 'user')"];
      const params: Array<string | number> = [];
      if (opts.botId) {
        clauses.push("(scope = 'bot' AND target_id = ?)");
        params.push(opts.botId);
      }
      if (opts.roomId) {
        clauses.push("(scope = 'room' AND target_id = ?)");
        params.push(opts.roomId);
      }
      rows = this.db
        .prepare(
          `SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, hit_count, last_recalled_at, active
           FROM memory_entries
           WHERE active = 1
             AND (until_ms IS NULL OR until_ms >= ?)
             AND (${clauses.join(" OR ")})
           ORDER BY pinned DESC, scope ASC, topic ASC, version_seq DESC
           LIMIT ?`,
        )
        .all(now, ...params, limit) as typeof rows;
    }

    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      targetId: r.target_id,
      topic: r.topic,
      text: r.text,
      tags: r.tags ?? "",
      pinned: r.pinned === 1,
      untilMs: r.until_ms,
      source: r.source,
      actor: r.actor,
      addedAt: r.added_at,
      versionSeq: r.version_seq,
      hitCount: r.hit_count,
      lastRecalledAt: r.last_recalled_at,
      active: r.active === 1,
    }));
  }

  listRetired(limit = 20): RetiredMemoryRow[] {
    const rows = this.db
      .prepare(
        `SELECT entry_id, scope, target_id, topic, text, reason, retired_by, retired_at
         FROM memory_retired
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      entry_id: string;
      scope: MemoryScope;
      target_id: string;
      topic: string;
      text: string;
      reason: string;
      retired_by: string;
      retired_at: number;
    }>;
    return rows.map((r) => ({
      id: r.entry_id,
      scope: r.scope,
      targetId: r.target_id,
      topic: r.topic,
      text: r.text,
      reason: r.reason,
      retiredBy: r.retired_by,
      retiredAtMs: r.retired_at,
    }));
  }

  getStats(): {
    activeEntries: number;
    topicEntries: number;
    retiredEntries: number;
    versionSeq: number;
  } {
    const active = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1")
        .get() as { c?: number }
    )?.c ?? 0;
    const topics = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1 AND topic != ''")
        .get() as { c?: number }
    )?.c ?? 0;
    const retired = (
      this.db.prepare("SELECT COUNT(*) AS c FROM memory_retired").get() as {
        c?: number;
      }
    )?.c ?? 0;
    return {
      activeEntries: active,
      topicEntries: topics,
      retiredEntries: retired,
      versionSeq: this.currentVersionSeq(),
    };
  }
}
