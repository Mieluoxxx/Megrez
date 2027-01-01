import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GroupMemory } from "./group-memory/store.js";

import {
  assertMemoryScope,
  memorySessionKey,
  resolveMemorySubjectKey,
  resolveVisibleMemoryTargets,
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
        const targetId = item.targetId ?? "";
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
    const scope = assertMemoryScope(opts.scope);
    const targetId = opts.targetId ?? "";
    const topic = opts.topic ?? "";
    const tags = (opts.entry.meta.tags ?? "").trim();
    const id =
      opts.entry.meta.id?.trim() ||
      entryHashId(scope, targetId, topic, opts.entry.text);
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
          scope,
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
        .run(ver, id, scope, targetId, topic, opts.entry.text, now);
      this.db.exec("COMMIT");

      return {
        id,
        scope,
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

  markSessionCursor(sessionId: string, versionSeq?: number, subjectKey?: string): void {
    if (!subjectKey) throw new Error("Missing memory visibility subject key");
    const storageKey = memorySessionKey(sessionId, subjectKey);
    const seq = versionSeq ?? this.currentVersionSeq();
    const prev = this.sessionCursorCache.get(storageKey) ?? 0;
    if (seq < prev) return;
    this.db
      .prepare(
        `INSERT INTO memory_session_cursors(session_id, last_version_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_version_seq = MAX(memory_session_cursors.last_version_seq, excluded.last_version_seq),
           updated_at = excluded.updated_at`,
      )
      .run(storageKey, seq, Date.now());
    this.sessionCursorCache.set(storageKey, Math.max(prev, seq));
  }

  clearSessionTracking(sessionId: string): void {
    const prefix = `${sessionId.length}:${sessionId}|`;
    for (const key of Array.from(this.sessionCursorCache.keys())) {
      if (key === sessionId || key.startsWith(prefix)) this.sessionCursorCache.delete(key);
    }
    for (const table of ["memory_session_cursors", "memory_session_recalled"]) {
      this.db
        .prepare(`DELETE FROM ${table} WHERE session_id = ? OR instr(session_id, ?) = 1`)
        .run(sessionId, prefix);
    }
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
    const visibility = {
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup: opts.isGroup,
    };
    const targets = resolveVisibleMemoryTargets(visibility);
    if (targets.length === 0) return [];
    const subjectKey = resolveMemorySubjectKey(visibility);
    const storageKey = memorySessionKey(opts.sessionId, subjectKey);
    const latest = this.currentVersionSeq();
    let since = this.sessionCursorCache.get(storageKey);
    if (since === undefined) {
      const curRow = this.db
        .prepare("SELECT last_version_seq FROM memory_session_cursors WHERE session_id = ?")
        .get(storageKey) as { last_version_seq?: number } | undefined;
      since = curRow?.last_version_seq ?? 0;
      this.sessionCursorCache.set(storageKey, since);
    }
    if (latest <= since) return [];
    const targetClauses: string[] = [];
    const targetParams: string[] = [];
    for (const target of targets) {
      if (target.scope === "global") {
        targetClauses.push("(scope = 'global')");
      } else if (target.targetId) {
        targetClauses.push("(scope = ? AND target_id = ?)");
        targetParams.push(target.scope, target.targetId);
      }
    }
    if (targetClauses.length === 0) return [];
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 500);
    const rows = this.db
      .prepare(
        `SELECT version_seq, entry_id, action, scope, target_id, topic, text
         FROM memory_deltas
         WHERE version_seq > ? AND topic = '' AND (` + targetClauses.join(" OR ") + `)
         ORDER BY version_seq ASC
         LIMIT ?`,
      )
      .all(since, ...targetParams, limit) as Array<{
      version_seq: number;
      entry_id: string;
      action: "upsert" | "retire";
      scope: MemoryScope;
      target_id: string;
      topic: string;
      text: string;
    }>;
    if (rows.length === 0) return [];
    const last = rows[rows.length - 1]!;
    this.markSessionCursor(opts.sessionId, last.version_seq, subjectKey);
    return rows.map((r) => ({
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
    const requestedScope = opts.scope ? assertMemoryScope(opts.scope) : undefined;
    const targets = resolveVisibleMemoryTargets({
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup: opts.isGroup,
    }).filter((target) => !requestedScope || target.scope === requestedScope);
    for (const target of targets) {
      if (target.scope === "global") {
        scopeClauses.push("(scope = 'global')");
      } else if (target.targetId) {
        scopeClauses.push("(scope = ? AND target_id = ?)");
        params.push(target.scope, target.targetId);
      }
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
    if (opts.scope) assertMemoryScope(opts.scope);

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

    const subjectKey = resolveMemorySubjectKey({
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup: opts.isGroup,
    });
    const recallSessionKey = opts.sessionId
      ? memorySessionKey(opts.sessionId, subjectKey)
      : undefined;
    if (recallSessionKey && opts.dedupInSession) {
      const recalledRows = this.db
        .prepare("SELECT entry_id FROM memory_session_recalled WHERE session_id = ?")
        .all(recallSessionKey) as Array<{ entry_id: string }>;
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
      const markRecalled = recallSessionKey
        ? this.db.prepare(
            "INSERT OR IGNORE INTO memory_session_recalled(session_id, entry_id, recalled_at) VALUES (?, ?, ?)",
          )
        : null;
      for (const hit of hits) {
        bump.run(now, hit.id);
        if (recallSessionKey) markRecalled?.run(recallSessionKey, hit.id, now);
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
    const existing = this.getReviewCursor(lifelineKey);
    const nextSeq =
      existing && existing.sessionId === sessionId
        ? Math.max(existing.lastSeq, lastSeq)
        : lastSeq;
    this.db
      .prepare(
        `INSERT INTO memory_review_cursors(lifeline_key, session_id, last_seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(lifeline_key) DO UPDATE SET
           session_id = excluded.session_id,
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`,
      )
      .run(lifelineKey, sessionId, nextSeq, Date.now());
  }

  private managementScopeClauses(opts?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: string;
    includeAll?: boolean;
  }): { clauses: string[]; params: Array<string | number> } {
    let scopeFilter: MemoryScope | undefined;
    if (opts?.scopeFilter !== undefined) {
      if (typeof opts.scopeFilter !== "string") {
        throw new Error("Unsupported memory scope. Use global, bot, or channel.");
      }
      scopeFilter = assertMemoryScope(opts.scopeFilter);
    }
    const roomId = opts?.roomId?.trim();
    if (roomId) {
      if (scopeFilter && scopeFilter !== "channel") {
        throw new Error("Memory scope " + scopeFilter + " is not accessible in a group channel");
      }
      return { clauses: ["scope = 'channel' AND target_id = ?"], params: [roomId] };
    }
    if (scopeFilter === "global") {
      return { clauses: ["scope = 'global'"], params: [] };
    }
    if (scopeFilter === "bot") {
      const botId = opts?.botId?.trim();
      if (!botId) throw new Error("botId is required for bot memory scope");
      return { clauses: ["scope = 'bot' AND target_id = ?"], params: [botId] };
    }
    if (scopeFilter === "channel") {
      throw new Error("roomId is required for channel memory scope");
    }
    if (opts?.includeAll) {
      return {
        clauses: ["scope IN ('global', 'bot', 'channel') AND NOT (scope = 'channel' AND target_id LIKE 'dm:%')"],
        params: [],
      };
    }
    const botId = opts?.botId?.trim();
    if (botId) {
      return { clauses: ["scope = 'bot' AND target_id = ?"], params: [botId] };
    }
    return { clauses: ["0 = 1"], params: [] };
  }

  listActiveEntries(opts?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: string;
    includeAll?: boolean;
    limit?: number;
  }): IndexedMemoryRow[] {
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    const now = Date.now();
    const scopeWhere = this.managementScopeClauses(opts);
    const clauses = [
      "active = 1",
      "(until_ms IS NULL OR until_ms >= ?)",
      ...scopeWhere.clauses,
    ];
    const params: Array<string | number> = [now, ...scopeWhere.params];
    const rows = this.db
      .prepare(
        `SELECT id, scope, target_id, topic, text, tags, pinned, until_ms, source, actor, added_at, version_seq, hit_count, last_recalled_at, active
         FROM memory_entries
         WHERE ${clauses.join(" AND ")}
         ORDER BY pinned DESC, scope ASC, target_id ASC, topic ASC, version_seq DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<{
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

  listRetired(limit = 20, filter?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: string;
    includeAll?: boolean;
  }): RetiredMemoryRow[] {
    const scopeWhere = filter
      ? this.managementScopeClauses(filter)
      : { clauses: ["scope IN ('global', 'bot', 'channel')"], params: [] as Array<string | number> };
    const rows = this.db
      .prepare(
        `SELECT entry_id, scope, target_id, topic, text, reason, retired_by, retired_at
         FROM memory_retired
         WHERE ` + scopeWhere.clauses.join(" AND ") + `
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(...scopeWhere.params, limit) as Array<{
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

  getStats(filter?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: string;
    includeAll?: boolean;
  }): {
    activeEntries: number;
    topicEntries: number;
    retiredEntries: number;
    versionSeq: number;
  } {
    const scopeWhere = filter
      ? this.managementScopeClauses(filter)
      : { clauses: ["scope IN ('global', 'bot', 'channel')"], params: [] as Array<string | number> };
    const whereSql = scopeWhere.clauses.join(" AND ");
    const active = (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1 AND ` + whereSql)
        .get(...scopeWhere.params) as { c?: number }
    )?.c ?? 0;
    const topics = (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1 AND topic != '' AND ` + whereSql)
        .get(...scopeWhere.params) as { c?: number }
    )?.c ?? 0;
    const retired = (
      this.db
        .prepare(`SELECT COUNT(*) AS c FROM memory_retired WHERE ` + whereSql)
        .get(...scopeWhere.params) as { c?: number }
    )?.c ?? 0;
    return {
      activeEntries: active,
      topicEntries: topics,
      retiredEntries: retired,
      versionSeq: this.currentVersionSeq(),
    };
  }
}
