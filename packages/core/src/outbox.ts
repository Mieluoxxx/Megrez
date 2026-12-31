import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Context } from "cordis";

import { expandHomePath, resolveMegrezHome } from "./config.js";
import { Logger, Service } from "./runtime.js";
import type { LifelineSessionHook } from "./session-hooks.js";

const logger = new Logger("megrez:outbox");

export type OutboxLevel = "L0" | "L1" | "L2";
export type OutboxKind =
  | "schedule_report"
  | "task_update"
  | "approval"
  | "alert"
  | "notice";
export type OutboxDelivery = "herdr" | "im" | "silent";
export type OutboxImStatus = "pending" | "sent" | "failed" | null;

export interface OutboxEventRecord {
  cursor: number;
  id: string;
  botId: string;
  kind: OutboxKind;
  level: OutboxLevel;
  title: string;
  body: string;
  sourceId: string | null;
  delivery: OutboxDelivery;
  platform: string | null;
  channelId: string | null;
  imStatus: OutboxImStatus;
  imError: string | null;
  createdAt: number;
  mergedIntoTurnAt: number | null;
  ackedAt: number | null;
}

export interface PublishOutboxInput {
  id?: string;
  botId: string;
  kind: OutboxKind;
  level: OutboxLevel;
  title: string;
  body: string;
  sourceId?: string | null;
  delivery?: OutboxDelivery;
  platform?: string | null;
  channelId?: string | null;
}

export interface OutboxServiceConfig {
  dbFile?: string | false;
  now?: () => number;
}

export type OutboxEventListener = (
  event: "outbox.event" | "outbox.acked",
  payload: Record<string, unknown>,
) => void;

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk_owner_[A-Za-z0-9_-]{8,}\b/g, "[redacted:sk_owner]"],
  [/\bsk_machine_[A-Za-z0-9_-]{8,}\b/g, "[redacted:sk_machine]"],
  [/\bsk-fish-[A-Za-z0-9_-]{8,}\b/g, "[redacted:sk-fish]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, "[redacted:gh_token]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[redacted:github_pat]"],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, "[redacted:api_key]"],
  [/\b(Bearer\s+)[A-Za-z0-9._-]{20,}\b/gi, "$1[redacted:bearer]"],
];

/**
 * Scrubs known credential and bearer token shapes before outbound persistence or IM dispatch
 * (inspired by Eta's captain-redaction hook).
 */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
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

export class OutboxStore {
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
      CREATE TABLE IF NOT EXISTS outbox_events (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        bot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        level TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_id TEXT,
        delivery TEXT NOT NULL,
        platform TEXT,
        channel_id TEXT,
        im_status TEXT,
        im_error TEXT,
        created_at INTEGER NOT NULL,
        merged_into_turn_at INTEGER,
        acked_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_bot_cursor
        ON outbox_events(bot_id, cursor);
      CREATE INDEX IF NOT EXISTS idx_outbox_unacked
        ON outbox_events(acked_at, level, cursor);
    `);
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

  private hydrate(row: Record<string, unknown>): OutboxEventRecord {
    const levelRaw = String(row.level || "L1");
    const level: OutboxLevel =
      levelRaw === "L0" || levelRaw === "L2" ? levelRaw : "L1";
    const kindRaw = String(row.kind || "notice");
    const kind: OutboxKind =
      kindRaw === "schedule_report" ||
      kindRaw === "task_update" ||
      kindRaw === "approval" ||
      kindRaw === "alert"
        ? kindRaw
        : "notice";
    const delRaw = String(row.delivery || "herdr");
    const delivery: OutboxDelivery =
      delRaw === "im" || delRaw === "silent" ? delRaw : "herdr";
    const imRaw = toOptString(row.im_status);
    const imStatus: OutboxImStatus =
      imRaw === "pending" || imRaw === "sent" || imRaw === "failed"
        ? imRaw
        : null;
    return {
      cursor: Number(row.cursor),
      id: String(row.id),
      botId: String(row.bot_id),
      kind,
      level,
      title: String(row.title || ""),
      body: String(row.body || ""),
      sourceId: toOptString(row.source_id),
      delivery,
      platform: toOptString(row.platform),
      channelId: toOptString(row.channel_id),
      imStatus,
      imError: toOptString(row.im_error),
      createdAt: Number(row.created_at ?? 0),
      mergedIntoTurnAt: toOptNumber(row.merged_into_turn_at),
      ackedAt: toOptNumber(row.acked_at),
    };
  }

  insert(input: {
    id: string;
    botId: string;
    kind: OutboxKind;
    level: OutboxLevel;
    title: string;
    body: string;
    sourceId: string | null;
    delivery: OutboxDelivery;
    platform: string | null;
    channelId: string | null;
    imStatus: OutboxImStatus;
    createdAt: number;
  }): OutboxEventRecord {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox_events (
          id, bot_id, kind, level, title, body, source_id,
          delivery, platform, channel_id, im_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.botId,
        input.kind,
        input.level,
        input.title,
        input.body,
        input.sourceId,
        input.delivery,
        input.platform,
        input.channelId,
        input.imStatus,
        input.createdAt,
      );
    const row = this.db
      .prepare("SELECT * FROM outbox_events WHERE id = ?")
      .get(input.id) as Record<string, unknown>;
    return this.hydrate(row);
  }

  updateImStatus(
    id: string,
    status: Exclude<OutboxImStatus, null>,
    error: string | null = null,
  ): OutboxEventRecord | null {
    this.db
      .prepare("UPDATE outbox_events SET im_status = ?, im_error = ? WHERE id = ?")
      .run(status, error ? error.slice(0, 1_000) : null, id);
    const row = this.db
      .prepare("SELECT * FROM outbox_events WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : null;
  }

  getLatestCursor(botId?: string): number {
    const row = (
      botId
        ? this.db
            .prepare("SELECT MAX(cursor) AS c FROM outbox_events WHERE bot_id = ?")
            .get(botId)
        : this.db.prepare("SELECT MAX(cursor) AS c FROM outbox_events").get()
    ) as { c?: number | null } | undefined;
    return Number(row?.c ?? 0);
  }

  poll(opts?: {
    botId?: string;
    afterCursor?: number;
    limit?: number;
    includeL0?: boolean;
    unackedOnly?: boolean;
  }): OutboxEventRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.botId) {
      clauses.push("bot_id = ?");
      params.push(opts.botId);
    }
    if (typeof opts?.afterCursor === "number" && opts.afterCursor > 0) {
      clauses.push("cursor > ?");
      params.push(opts.afterCursor);
    }
    if (!opts?.includeL0) {
      clauses.push("level != 'L0'");
    }
    if (opts?.unackedOnly) {
      clauses.push("acked_at IS NULL");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
    const rows = this.db
      .prepare(`SELECT * FROM outbox_events ${where} ORDER BY cursor ASC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  listPendingForTurnMerge(botId: string, limit = 5): OutboxEventRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_events
         WHERE bot_id = ?
           AND level != 'L0'
           AND acked_at IS NULL
           AND merged_into_turn_at IS NULL
         ORDER BY cursor ASC
         LIMIT ?`,
      )
      .all(botId, Math.max(1, Math.min(20, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  markMergedIntoTurn(cursors: readonly number[], now: number): void {
    if (cursors.length === 0) return;
    const stmt = this.db.prepare(
      "UPDATE outbox_events SET merged_into_turn_at = ? WHERE cursor = ?",
    );
    for (const c of cursors) {
      stmt.run(now, c);
    }
  }

  ack(opts: { id?: string; upToCursor?: number; botId?: string; now?: number }): number {
    const now = opts.now ?? Date.now();
    if (opts.id) {
      const res = this.db
        .prepare("UPDATE outbox_events SET acked_at = COALESCE(acked_at, ?) WHERE id = ?")
        .run(now, opts.id);
      return Number(res.changes ?? 0);
    }
    const clauses = ["acked_at IS NULL"];
    const params: Array<string | number> = [now];
    if (opts.botId) {
      clauses.push("bot_id = ?");
      params.push(opts.botId);
    }
    if (typeof opts.upToCursor === "number") {
      clauses.push("cursor <= ?");
      params.push(opts.upToCursor);
    }
    const res = this.db
      .prepare(`UPDATE outbox_events SET acked_at = ? WHERE ${clauses.join(" AND ")}`)
      .run(...params);
    return Number(res.changes ?? 0);
  }

  countUnackedL2(botId?: string): number {
    const row = (
      botId
        ? this.db
            .prepare(
              "SELECT COUNT(*) AS n FROM outbox_events WHERE bot_id = ? AND level = 'L2' AND acked_at IS NULL",
            )
            .get(botId)
        : this.db
            .prepare("SELECT COUNT(*) AS n FROM outbox_events WHERE level = 'L2' AND acked_at IS NULL")
            .get()
    ) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  countUnackedByKind(botId: string, kind: OutboxKind): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM outbox_events WHERE bot_id = ? AND kind = ? AND acked_at IS NULL",
      )
      .get(botId, kind) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  getLatestUnackedByKind(botId: string, kind: OutboxKind): OutboxEventRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM outbox_events WHERE bot_id = ? AND kind = ? AND acked_at IS NULL ORDER BY cursor DESC LIMIT 1",
      )
      .get(botId, kind) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : null;
  }
}

/**
 * Persistent per-host Outbox (`ctx.outbox`) with monotonic cursors, L0/L1/L2 gating,
 * secret redaction, unified IM delivery, and composable Lifeline SessionHooks.
 */
export class OutboxService extends Service<OutboxServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["federation"],
  };

  readonly store: OutboxStore;
  private readonly nowFn: () => number;
  private readonly listeners = new Set<OutboxEventListener>();
  private readonly consecutiveErrorsByBot = new Map<string, number>();

  constructor(ctx: Context, config: OutboxServiceConfig = {}) {
    super(ctx, "outbox", false);
    this.config = config;
    this.nowFn = config.now ?? Date.now;
    const dbPath =
      config.dbFile === false
        ? ":memory:"
        : config.dbFile
          ? path.resolve(expandHomePath(config.dbFile))
          : path.join(resolveMegrezHome(), "outbox.sqlite");
    this.store = new OutboxStore(dbPath);
  }

  private getHostId(): string {
    return this.ctx.federation?.hostId ?? "local";
  }

  onEvent(listener: OutboxEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitEvent(
    event: "outbox.event" | "outbox.acked",
    payload: Record<string, unknown>,
  ): void {
    for (const listener of this.listeners) {
      try {
        listener(event, payload);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  protected async start(): Promise<void> {
    this.registerSessionHooks();
    await this.registerBotTools();
    logger.info(
      `OutboxService ready (cursor=${this.store.getLatestCursor()}, unackedL2=${this.store.countUnackedL2()})`,
    );
  }

  protected stop(): void {
    this.store.close();
  }

  private registerSessionHooks(): void {
    const contextHook: LifelineSessionHook = {
      id: "outbox:context-hook",
      beforeTurn: (ctx) => {
        if (ctx.triggerSource !== "user") return null;
        const pending = this.store.listPendingForTurnMerge(ctx.bot.id, 5);
        if (pending.length === 0) return null;
        this.store.markMergedIntoTurn(
          pending.map((p) => p.cursor),
          this.nowFn(),
        );
        const lines = [
          `<pending_outbox bot="${ctx.bot.id}" count="${pending.length}">`,
          "Recent background reports or alerts delivered to Outbox since your last human turn (mention briefly if relevant to the user's message):",
          ...pending.map(
            (e) =>
              `- [${e.level}/${e.kind} #${e.cursor}] ${e.title}: ${e.body.slice(0, 240).replace(/\s+/g, " ")}`,
          ),
          "</pending_outbox>",
        ];
        return {
          preTurnNotices: [{ source: "outbox-context", text: lines.join("\n") }],
        };
      },
    };

    const telemetryHook: LifelineSessionHook = {
      id: "outbox:telemetry-hook",
      afterTurn: async (ctx) => {
        if (!ctx.result.error) {
          this.consecutiveErrorsByBot.set(ctx.bot.id, 0);
          return;
        }
        const count = (this.consecutiveErrorsByBot.get(ctx.bot.id) ?? 0) + 1;
        this.consecutiveErrorsByBot.set(ctx.bot.id, count);
        if (count === 2) {
          await this.publish({
            botId: ctx.bot.id,
            kind: "alert",
            level: "L2",
            title: `${ctx.bot.name || ctx.bot.id} failed ${count} turns in a row`,
            body: ctx.result.error,
            sourceId: `turn-error:${ctx.sessionId}`,
            delivery: "herdr",
          });
        }
      },
    };

    this.ctx.lifeline.registerSessionHook(this.ctx, contextHook);
    this.ctx.lifeline.registerSessionHook(this.ctx, telemetryHook);
  }

  private async registerBotTools(): Promise<void> {
    const tools = [
      {
        name: "outbox_list",
        description: "List recent persistent Outbox reports, alerts, and notifications on this host.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            botId: { type: "string" },
            unackedOnly: { type: "boolean" },
            limit: { type: "number" },
          },
        },
        execute: async (args: Record<string, unknown>, tctx: { botId?: string }) =>
          JSON.stringify(
            this.poll({
              botId: typeof args.botId === "string" ? args.botId : tctx.botId,
              unackedOnly: args.unackedOnly === true,
              limit: Number(args.limit ?? 20),
            }),
            null,
            2,
          ),
      },
      {
        name: "outbox_ack",
        description: "Acknowledge Outbox items up to a cursor or by ID.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            id: { type: "string" },
            upToCursor: { type: "number" },
            botId: { type: "string" },
          },
        },
        execute: async (args: Record<string, unknown>, tctx: { botId?: string }) =>
          JSON.stringify(
            this.ack({
              id: typeof args.id === "string" ? args.id : undefined,
              upToCursor:
                typeof args.upToCursor === "number" ? args.upToCursor : undefined,
              botId: typeof args.botId === "string" ? args.botId : tctx.botId,
            }),
          ),
      },
    ];
    for (const tool of tools) {
      await this.ctx.agentTools.registerTool(tool, this.ctx).catch((err) => {
        logger.warn(`Failed to register outbox tool ${tool.name}: ${String(err)}`);
      });
    }
  }

  async publish(input: PublishOutboxInput): Promise<OutboxEventRecord> {
    const id = input.id?.trim() || `obx_${crypto.randomBytes(6).toString("hex")}`;
    const delivery: OutboxDelivery =
      input.delivery === "im" || input.delivery === "silent"
        ? input.delivery
        : "herdr";
    const title = redactSecrets(input.title.trim() || input.kind).slice(0, 200);
    const body = redactSecrets(input.body.trim()).slice(0, 12_000);
    const platform = input.platform?.trim() || null;
    const channelId = input.channelId?.trim() || null;
    const needsIm = delivery === "im" && Boolean(platform && channelId && body);

    let record = this.store.insert({
      id,
      botId: input.botId.trim(),
      kind: input.kind,
      level: input.level,
      title,
      body,
      sourceId: input.sourceId?.trim() || null,
      delivery,
      platform,
      channelId,
      imStatus: needsIm ? "pending" : null,
      createdAt: this.nowFn(),
    });

    if (needsIm && record.imStatus === "pending") {
      const adapterBot = this.ctx.bots?.find(
        (b) => b.platform === platform && b.isActive,
      );
      if (!adapterBot) {
        record =
          this.store.updateImStatus(
            record.id,
            "failed",
            `No active IM adapter bot for platform "${platform}"`,
          ) ?? record;
      } else {
        try {
          await adapterBot.sendMessage(channelId!, body);
          record = this.store.updateImStatus(record.id, "sent", null) ?? record;
        } catch (err) {
          record =
            this.store.updateImStatus(
              record.id,
              "failed",
              err instanceof Error ? err.message : String(err),
            ) ?? record;
        }
      }
    }

    if (record.level !== "L0") {
      this.emitEvent("outbox.event", {
        host_id: this.getHostId(),
        bot_id: record.botId,
        event: record,
        latest_cursor: this.store.getLatestCursor(record.botId),
        unacked_l2: this.store.countUnackedL2(record.botId),
      });
    }

    return record;
  }

  poll(opts?: {
    botId?: string;
    afterCursor?: number;
    limit?: number;
    includeL0?: boolean;
    unackedOnly?: boolean;
  }): {
    items: OutboxEventRecord[];
    latestCursor: number;
    unackedL2Count: number;
  } {
    const items = this.store.poll(opts);
    return {
      items,
      latestCursor: this.store.getLatestCursor(opts?.botId),
      unackedL2Count: this.store.countUnackedL2(opts?.botId),
    };
  }

  ack(opts: { id?: string; upToCursor?: number; botId?: string }): {
    ok: true;
    acked: number;
    latestCursor: number;
    unackedL2Count: number;
  } {
    const acked = this.store.ack({ ...opts, now: this.nowFn() });
    const latestCursor = this.store.getLatestCursor(opts.botId);
    const unackedL2Count = this.store.countUnackedL2(opts.botId);
    if (acked > 0) {
      this.emitEvent("outbox.acked", {
        host_id: this.getHostId(),
        ...(opts.botId ? { bot_id: opts.botId } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        ...(typeof opts.upToCursor === "number" ? { up_to_cursor: opts.upToCursor } : {}),
        latest_cursor: latestCursor,
        unacked_l2: unackedL2Count,
      });
    }
    return { ok: true, acked, latestCursor, unackedL2Count };
  }
}
