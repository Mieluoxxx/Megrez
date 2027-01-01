import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Context } from "cordis";

import { expandHomePath, resolveMegrezHome } from "./config.js";
import { Logger, Service } from "./runtime.js";
import type { LifelineTriggerSource } from "./session-hooks.js";

const logger = new Logger("megrez:inbox");

export type InboxStatus = "pending" | "claimed" | "done" | "failed" | "unknown";

export interface InboxEventRecord {
  seq: number;
  idempotencyKey: string | null;
  sessionKey: string;
  origin: LifelineTriggerSource;
  botId: string;
  payload: Record<string, unknown>;
  status: InboxStatus;
  attempts: number;
  availableAt: number;
  leaseUntil: number | null;
  startedAt: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueInboxInput {
  idempotencyKey?: string | null;
  sessionKey: string;
  origin: LifelineTriggerSource;
  botId: string;
  payload: Record<string, unknown>;
  delayMs?: number;
}

export interface InboxServiceConfig {
  dbFile?: string | false;
  coalesceWindowMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  now?: () => number;
}

export type InboxHandler = (
  batch: InboxEventRecord[],
) => Promise<{
  ok: boolean;
  error?: string;
  rateLimited?: boolean;
  sideEffects?: "none" | "produced" | "unknown";
}>;

const DEFAULT_COALESCE_WINDOW_MS = 1_200;
const DEFAULT_LEASE_MS = 180_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const VALID_ORIGINS: ReadonlySet<string> = new Set([
  "user",
  "schedule",
  "peer",
  "room",
  "system",
  "verify",
]);

function normalizeInboxPayload(
  raw: unknown,
  origin?: LifelineTriggerSource,
): Record<string, unknown> {
  const payload =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  payload.isOwner =
    origin === undefined ? payload.isOwner === true : origin === "user" && payload.isOwner === true;
  return payload;
}

function normalizeInboxOrigin(raw: unknown): LifelineTriggerSource | null {
  return typeof raw === "string" && VALID_ORIGINS.has(raw)
    ? (raw as LifelineTriggerSource)
    : null;
}

function normalizeBatchMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeBatchMetadata);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = normalizeBatchMetadata(record[key]);
    }
    return sorted;
  }
  return value;
}

function inboxBatchKey(record: InboxEventRecord): string {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record.payload)) {
    if (key === "input") continue;
    metadata[key] = value;
  }
  return JSON.stringify([
    record.botId,
    record.sessionKey,
    record.origin,
    normalizeBatchMetadata(metadata),
  ]);
}

function errorHasNoSideEffects(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { sideEffects?: unknown }).sideEffects === "none";
}

function toOptString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s || null;
}

function toOptNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function isRateLimitError(err: string | undefined): boolean {
  if (!err) return false;
  return /\b429\b|rate[ _-]?limit|quota|too many requests|overloaded|capacity/i.test(err);
}

export class InboxStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbPath: string, existingDb?: DatabaseSync) {
    if (existingDb) {
      this.db = existingDb;
      this.ownsDb = false;
    } else {
      if (dbPath !== ":memory:") {
        mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      }
      this.db = new DatabaseSync(dbPath);
      this.ownsDb = true;
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
      this.db.exec("PRAGMA busy_timeout = 5000;");
    }
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS inbox_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT UNIQUE,
        session_key TEXT NOT NULL,
        origin TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL,
        lease_until INTEGER,
        started_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_inbox_status_session
        ON inbox_events(status, session_key, available_at, seq);
      CREATE INDEX IF NOT EXISTS idx_inbox_lease
        ON inbox_events(status, lease_until);
    `);
    const cols = this.db
      .prepare("PRAGMA table_info(inbox_events)")
      .all() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === "started_at")) {
      this.db.exec("ALTER TABLE inbox_events ADD COLUMN started_at INTEGER;");
    }
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // ignore double-close
      }
    }
  }

  private hydrate(row: Record<string, unknown>): InboxEventRecord {
    const statusRaw = String(row.status || "pending");
    const status: InboxStatus =
      statusRaw === "claimed" ||
      statusRaw === "done" ||
      statusRaw === "failed" ||
      statusRaw === "unknown"
        ? statusRaw
        : "pending";
    const originRaw = String(row.origin || "user");
    const origin: LifelineTriggerSource =
      originRaw === "schedule" ||
      originRaw === "peer" ||
      originRaw === "room" ||
      originRaw === "system" ||
      originRaw === "verify"
        ? originRaw
        : "user";
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row.payload_json || "{}"));
      if (parsed && typeof parsed === "object") {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    return {
      seq: Number(row.seq),
      idempotencyKey: toOptString(row.idempotency_key),
      sessionKey: String(row.session_key),
      origin,
      botId: String(row.bot_id),
      payload: normalizeInboxPayload(payload, origin),
      status,
      attempts: Number(row.attempts ?? 0),
      availableAt: Number(row.available_at ?? 0),
      leaseUntil: toOptNumber(row.lease_until),
      startedAt: toOptNumber(row.started_at),
      error: toOptString(row.error),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  enqueue(
    input: EnqueueInboxInput,
    now = Date.now(),
  ): { record: InboxEventRecord; deduplicated: boolean } {
    const sessionKey = toOptString(input.sessionKey);
    if (!sessionKey) throw new Error("Inbox event requires sessionKey");
    const botId = toOptString(input.botId);
    if (!botId) throw new Error("Inbox event requires botId");
    const origin = normalizeInboxOrigin(input.origin);
    if (!origin) throw new Error(`Invalid inbox origin: ${String(input.origin)}`);
    const payload = normalizeInboxPayload(input.payload, origin);
    const key = input.idempotencyKey?.trim() || null;
    if (key) {
      const existing = this.db
        .prepare("SELECT * FROM inbox_events WHERE idempotency_key = ?")
        .get(key) as Record<string, unknown> | undefined;
      if (existing) {
        return { record: this.hydrate(existing), deduplicated: true };
      }
    }
    const availableAt = now + Math.max(0, Math.floor(input.delayMs ?? 0));
    const res = this.db
      .prepare(
        `INSERT INTO inbox_events (
          idempotency_key, session_key, origin, bot_id, payload_json,
          status, attempts, available_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .run(
        key,
        sessionKey,
        origin,
        botId,
        JSON.stringify(payload),
        availableAt,
        now,
        now,
      );
    const seq = Number(res.lastInsertRowid);
    const row = this.db
      .prepare("SELECT * FROM inbox_events WHERE seq = ?")
      .get(seq) as Record<string, unknown>;
    return { record: this.hydrate(row), deduplicated: false };
  }

  recoverExpiredLeases(
    now = Date.now(),
    forceAllClaimed = false,
    _maxAttempts?: number,
  ): number {
    const scope = forceAllClaimed
      ? ""
      : " AND lease_until IS NOT NULL AND lease_until <= ?";
    const scopeParams = forceAllClaimed ? [] : [now];
    let changed = 0;
    const requeue = this.db
      .prepare(
        `UPDATE inbox_events
         SET status = 'pending', lease_until = NULL, started_at = NULL,
             attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
             available_at = ?, updated_at = ?
         WHERE status = 'claimed' AND started_at IS NULL${scope}`,
      )
      .run(now, now, ...scopeParams);
    changed += Number(requeue.changes ?? 0);
    const unknown = this.db
      .prepare(
        `UPDATE inbox_events
         SET status = 'unknown', lease_until = NULL,
             error = COALESCE(error, ?), updated_at = ?
         WHERE status = 'claimed' AND started_at IS NOT NULL${scope}`,
      )
      .run(
        forceAllClaimed
          ? "Process stopped while executing; result unknown"
          : "Lease expired while executing; result unknown",
        now,
        ...scopeParams,
      );
    changed += Number(unknown.changes ?? 0);
    return changed;
  }

  listPendingSessionKeys(now = Date.now()): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT session_key FROM inbox_events
         WHERE status = 'pending' AND available_at <= ?
         ORDER BY seq ASC`,
      )
      .all(now) as Array<{ session_key: string }>;
    return rows.map((r) => String(r.session_key));
  }

  hasActiveClaim(sessionKey: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS hit FROM inbox_events WHERE session_key = ? AND status = 'claimed' LIMIT 1",
      )
      .get(sessionKey) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  /**
   * Claims a serial batch for one session:
   * - Human turns are claimed 1-by-1 in FIFO order;
   * - Multiple ready background/peer/team items for the same session are coalesced into one batch.
   */
  claimNextBatch(
    sessionKey: string,
    opts: { now?: number; leaseMs?: number; maxCoalesce?: number } = {},
  ): InboxEventRecord[] {
    const now = opts.now ?? Date.now();
    const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
    const maxCoalesce = Math.max(1, Math.min(10, opts.maxCoalesce ?? 6));
    if (this.hasActiveClaim(sessionKey)) return [];

    const ready = this.db
      .prepare(
        `SELECT * FROM inbox_events
         WHERE session_key = ? AND status = 'pending' AND available_at <= ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(sessionKey, now, maxCoalesce) as Array<Record<string, unknown>>;
    if (ready.length === 0) return [];

    const hydrated = ready.map((r) => this.hydrate(r));
    const first = hydrated[0]!;
    const batch: InboxEventRecord[] = [first];

    if (first.origin !== "user") {
      const key = inboxBatchKey(first);
      for (let i = 1; i < hydrated.length; i++) {
        const next = hydrated[i]!;
        if (next.origin === "user" || inboxBatchKey(next) !== key) break;
        batch.push(next);
      }
    }

    const leaseUntil = now + leaseMs;
    const stmt = this.db.prepare(
      `UPDATE inbox_events
       SET status = 'claimed', attempts = attempts + 1, lease_until = ?, started_at = NULL, updated_at = ?
       WHERE seq = ? AND status = 'pending'`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of batch) {
        const res = stmt.run(leaseUntil, now, item.seq);
        if (Number(res.changes ?? 0) !== 1) {
          throw new Error(`Inbox event ${item.seq} is no longer pending`);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
    return batch.map((item) => ({
      ...item,
      status: "claimed",
      attempts: item.attempts + 1,
      leaseUntil,
      startedAt: null,
      updatedAt: now,
    }));
  }

  markStarted(seqs: readonly number[], now = Date.now()): boolean {
    if (seqs.length === 0) return true;
    const stmt = this.db.prepare(
      `UPDATE inbox_events
       SET started_at = ?, updated_at = ?
       WHERE seq = ? AND status = 'claimed' AND started_at IS NULL`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const seq of seqs) {
        const res = stmt.run(now, now, seq);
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

  renewLeases(seqs: readonly number[], leaseUntil: number, now = Date.now()): void {
    if (seqs.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE inbox_events
       SET lease_until = ?, updated_at = ?
       WHERE seq = ? AND status = 'claimed'`,
    );
    for (const seq of seqs) stmt.run(leaseUntil, now, seq);
  }

  markDone(seqs: readonly number[], now = Date.now()): void {
    const stmt = this.db.prepare(
      `UPDATE inbox_events
       SET status = 'done', lease_until = NULL, error = NULL, updated_at = ?
       WHERE seq = ? AND status = 'claimed'`,
    );
    for (const seq of seqs) stmt.run(now, seq);
  }

  requeueOrFail(
    seqs: readonly number[],
    opts: { error: string; maxAttempts: number; backoffMs: number; now?: number },
  ): void {
    const now = opts.now ?? Date.now();
    const getStmt = this.db.prepare("SELECT attempts FROM inbox_events WHERE seq = ?");
    const retryStmt = this.db.prepare(
      `UPDATE inbox_events
       SET status = 'pending', lease_until = NULL, started_at = NULL,
           available_at = ?, error = ?, updated_at = ?
       WHERE seq = ? AND status = 'claimed'`,
    );
    const failStmt = this.db.prepare(
      `UPDATE inbox_events
       SET status = 'failed', lease_until = NULL, started_at = NULL,
           error = ?, updated_at = ?
       WHERE seq = ? AND status = 'claimed'`,
    );
    const errText = opts.error.slice(0, 1_000);
    for (const seq of seqs) {
      const row = getStmt.get(seq) as { attempts?: number } | undefined;
      const attempts = Number(row?.attempts ?? 1);
      if (attempts < opts.maxAttempts) {
        retryStmt.run(now + opts.backoffMs, errText, now, seq);
      } else {
        failStmt.run(errText, now, seq);
      }
    }
  }

  markUnknown(seqs: readonly number[], error: string, now = Date.now()): void {
    const stmt = this.db.prepare(
      `UPDATE inbox_events
       SET status = 'unknown', lease_until = NULL, error = ?, updated_at = ?
       WHERE seq = ? AND status = 'claimed'`,
    );
    const errText = error.slice(0, 1_000);
    for (const seq of seqs) stmt.run(errText, now, seq);
  }

  list(opts?: {
    botId?: string;
    status?: InboxStatus | "all";
    limit?: number;
  }): InboxEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.botId) {
      clauses.push("bot_id = ?");
      params.push(opts.botId);
    }
    if (opts?.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM inbox_events ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  clearSettled(botId?: string): number {
    const res = botId
      ? this.db
          .prepare(
            "DELETE FROM inbox_events WHERE bot_id = ? AND status IN ('done', 'failed')",
          )
          .run(botId)
      : this.db
          .prepare("DELETE FROM inbox_events WHERE status IN ('done', 'failed')")
          .run();
    return Number(res.changes ?? 0);
  }
}

/**
 * Persistent Inbox + Zero-LLM Gate (`ctx.inbox`):
 * - Persists queued turns to SQLite (`~/.megrez/inbox.sqlite`) with idempotency keys & lease recovery;
 * - Enforces per-session serial / cross-session parallel dispatch;
 * - Coalesces bursty non-human events into one turn before invoking any LLM;
 * - Applies rate-limit / quota cooldown backoff without busy-looping.
 */
export class InboxService extends Service<InboxServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["team", "outbox"],
  };

  readonly store: InboxStore;
  private readonly coalesceWindowMs: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly nowFn: () => number;
  private readonly cooldownUntilBySession = new Map<string, number>();
  private readonly activeDispatchSessions = new Set<string>();
  private readonly activeBatches = new Set<Promise<void>>();
  private readonly activeLeases = new Map<string, number[]>();
  private handler: InboxHandler | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(ctx: Context, config: InboxServiceConfig = {}) {
    super(ctx, "inbox", false);
    this.config = config;
    this.coalesceWindowMs = config.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS;
    this.leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
    this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.nowFn = config.now ?? Date.now;
    const dbPath =
      config.dbFile === false
        ? ":memory:"
        : config.dbFile
          ? path.resolve(expandHomePath(config.dbFile))
          : path.join(resolveMegrezHome(), "inbox.sqlite");
    this.store = new InboxStore(dbPath);
  }

  setHandler(handler: InboxHandler): void {
    this.handler = handler;
    if (this.running) void this.pump();
  }

  protected async start(): Promise<void> {
    const recovered = this.store.recoverExpiredLeases(
      this.nowFn(),
      true,
      this.maxAttempts,
    );
    if (recovered > 0) {
      logger.warn(`Recovered ${recovered} unfinished inbox event(s) after restart`);
    }
    this.running = true;
    this.timer = setInterval(() => {
      const now = this.nowFn();
      for (const seqs of this.activeLeases.values()) {
        this.store.renewLeases(seqs, now + this.leaseMs, now);
      }
      this.store.recoverExpiredLeases(now, false, this.maxAttempts);
      void this.pump();
    }, 1_000);
    this.timer.unref?.();
    logger.info("InboxService ready (persistent queue + zero-LLM gate)");
  }

  protected async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await Promise.allSettled(Array.from(this.activeBatches));
    this.store.close();
  }

  enqueue(input: EnqueueInboxInput): { record: InboxEventRecord; deduplicated: boolean } {
    const botId = typeof input.botId === "string" ? input.botId.trim() : "";
    if (!botId) throw new Error("Inbox event requires botId");
    const bot = this.ctx.team?.getBot(botId);
    if (!bot) throw new Error(`Inbox target bot "${botId}" not found`);
    const botUuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!botUuid) {
      throw new Error(`Inbox target bot "${botId}" has no registered UUID`);
    }
    const rawPayload =
      input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
        ? input.payload
        : {};
    const payload: Record<string, unknown> = { ...rawPayload, botUuid };
    const boundInput: EnqueueInboxInput = { ...input, botId, payload };
    const delayMs =
      boundInput.delayMs !== undefined
        ? boundInput.delayMs
        : boundInput.origin === "user"
          ? 0
          : this.coalesceWindowMs;
    const res = this.store.enqueue({ ...boundInput, delayMs }, this.nowFn());
    if (!res.deduplicated && this.running && delayMs === 0) {
      void this.pump();
    }
    return res;
  }

  getCooldownRemainingMs(sessionKey: string): number {
    const until = this.cooldownUntilBySession.get(sessionKey) ?? 0;
    return Math.max(0, until - this.nowFn());
  }

  async pump(): Promise<number> {
    if (!this.handler || !this.running) return 0;
    const now = this.nowFn();
    const sessions = this.store.listPendingSessionKeys(now);
    let dispatched = 0;

    for (const sessionKey of sessions) {
      if (!this.running) break;
      if (this.activeDispatchSessions.has(sessionKey)) continue;
      if (this.getCooldownRemainingMs(sessionKey) > 0) continue;
      if (this.ctx.lifeline?.isBusy(sessionKey)) continue;

      const batch = this.store.claimNextBatch(sessionKey, {
        now,
        leaseMs: this.leaseMs,
      });
      if (batch.length === 0) continue;

      dispatched += batch.length;
      this.activeDispatchSessions.add(sessionKey);
      this.activeLeases.set(sessionKey, batch.map((item) => item.seq));
      const task = this.runBatch(sessionKey, batch).catch((err) => {
        logger.warn(`Inbox batch for ${sessionKey} failed: ${String(err)}`);
      });
      this.activeBatches.add(task);
      void task.finally(() => {
        this.activeBatches.delete(task);
      });
    }

    return dispatched;
  }

  private async runBatch(
    sessionKey: string,
    batch: InboxEventRecord[],
  ): Promise<void> {
    const seqs = batch.map((b) => b.seq);
    let started = false;
    try {
      if (!this.store.markStarted(seqs, this.nowFn())) {
        logger.warn(`Inbox batch for ${sessionKey} lost its lease before start`);
        return;
      }
      started = true;
      const outcome = await this.handler!(batch);
      if (outcome.ok) {
        this.cooldownUntilBySession.delete(sessionKey);
        this.store.markDone(seqs, this.nowFn());
      } else {
        const rateLimited = outcome.rateLimited || isRateLimitError(outcome.error);
        const attempt = Math.max(...batch.map((b) => b.attempts));
        const backoffMs = rateLimited
          ? Math.min(180_000, 30_000 * 2 ** Math.max(0, attempt - 1))
          : Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt - 1));
        if (rateLimited) {
          this.cooldownUntilBySession.set(sessionKey, this.nowFn() + backoffMs);
        }
        if (outcome.sideEffects === "none") {
          this.store.requeueOrFail(seqs, {
            error: outcome.error || "Turn failed",
            maxAttempts: this.maxAttempts,
            backoffMs,
            now: this.nowFn(),
          });
        } else {
          this.store.markUnknown(
            seqs,
            outcome.error
              ? `Execution failed after start; result unknown: ${outcome.error}`
              : "Execution failed after start; result unknown",
            this.nowFn(),
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!started) {
        const rateLimited = isRateLimitError(msg);
        const backoffMs = rateLimited ? 30_000 : 10_000;
        try {
          this.store.requeueOrFail(seqs, {
            error: msg,
            maxAttempts: this.maxAttempts,
            backoffMs,
            now: this.nowFn(),
          });
        } catch (requeueErr) {
          logger.warn(
            `Failed to requeue unstarted inbox batch for ${sessionKey}: ${String(requeueErr)}`,
          );
        }
      } else if (errorHasNoSideEffects(err)) {
        const rateLimited = isRateLimitError(msg);
        const backoffMs = rateLimited ? 30_000 : 10_000;
        if (rateLimited) {
          this.cooldownUntilBySession.set(sessionKey, this.nowFn() + backoffMs);
        }
        this.store.requeueOrFail(seqs, {
          error: msg,
          maxAttempts: this.maxAttempts,
          backoffMs,
          now: this.nowFn(),
        });
      } else {
        this.store.markUnknown(
          seqs,
          `Execution failed after start; result unknown: ${msg}`,
          this.nowFn(),
        );
      }
    } finally {
      this.activeDispatchSessions.delete(sessionKey);
      this.activeLeases.delete(sessionKey);
    }
  }

  /** Helper to coalesce multiple Inbox records' text into one crisp turn prompt. */
  static formatCoalescedBatch(batch: readonly InboxEventRecord[]): string {
    if (batch.length === 1) {
      return String(batch[0]!.payload.input ?? "");
    }
    const header = `<coalesced_events count="${batch.length}">`;
    const body = batch
      .map((item, idx) => {
        const from =
          typeof item.payload.userName === "string"
            ? item.payload.userName
            : item.origin;
        const text = String(item.payload.input ?? "").trim();
        return `[${idx + 1}/${batch.length} origin=${item.origin} from=${from}]\n${text}`;
      })
      .join("\n\n");
    return `${header}\n${body}\n</coalesced_events>`;
  }

  makeIdempotencyKey(prefix: string, raw: string): string {
    const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
    return `${prefix}:${hash}`;
  }
}
