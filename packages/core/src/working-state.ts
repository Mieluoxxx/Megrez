import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Context } from "cordis";

import { expandHomePath, resolveMegrezHome } from "./config.js";
import { Logger, Service } from "./runtime.js";
import type { LifelineSessionHook } from "./session-hooks.js";

const logger = new Logger("megrez:working-state");

export type WorkingStateCategory =
  | "correction"
  | "constraint"
  | "open_question"
  | "gap";

export interface WorkingStateEntry {
  id: string;
  botId: string;
  lifelineKey: string;
  category: WorkingStateCategory;
  content: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkingStateServiceConfig {
  dbFile?: string | false;
  now?: () => number;
}

const VALID_CATEGORIES = new Set<WorkingStateCategory>([
  "correction",
  "constraint",
  "open_question",
  "gap",
]);

function normalizeCategory(raw: unknown): WorkingStateCategory {
  const s = String(raw ?? "constraint").trim().toLowerCase() as WorkingStateCategory;
  if (VALID_CATEGORIES.has(s)) return s;
  throw new Error(
    `Invalid working_state category "${String(raw)}". Use: correction, constraint, open_question, or gap.`,
  );
}

export class WorkingStateStore {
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
      CREATE TABLE IF NOT EXISTS working_state_entries (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        lifeline_key TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        rev INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_ws_bot_lifeline
        ON working_state_entries(bot_id, lifeline_key, rev);
    `);
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
    }
  }

  private hydrate(row: Record<string, unknown>): WorkingStateEntry {
    return {
      id: String(row.id),
      botId: String(row.bot_id),
      lifelineKey: String(row.lifeline_key),
      category: normalizeCategory(row.category),
      content: String(row.content || ""),
      rev: Number(row.rev ?? 0),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  getMaxRev(botId: string, lifelineKey: string): number {
    const row = this.db
      .prepare(
        "SELECT MAX(rev) AS r FROM working_state_entries WHERE bot_id = ? AND lifeline_key = ?",
      )
      .get(botId, lifelineKey) as { r?: number | null } | undefined;
    return Number(row?.r ?? 0);
  }

  upsert(
    input: {
      id?: string;
      botId: string;
      lifelineKey: string;
      category: WorkingStateCategory;
      content: string;
    },
    now = Date.now(),
  ): WorkingStateEntry {
    const content = input.content.trim().slice(0, 2_000);
    if (!content) throw new Error("working_state content cannot be empty");
    const category = normalizeCategory(input.category);
    const id = input.id?.trim() || `ws_${crypto.randomBytes(4).toString("hex")}`;
    const nextRev = this.getMaxRev(input.botId, input.lifelineKey) + 1;
    this.db
      .prepare(
        `INSERT INTO working_state_entries (id, bot_id, lifeline_key, category, content, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           content = excluded.content,
           rev = excluded.rev,
           updated_at = excluded.updated_at`,
      )
      .run(id, input.botId, input.lifelineKey, category, content, nextRev, now, now);
    const row = this.db
      .prepare("SELECT * FROM working_state_entries WHERE id = ?")
      .get(id) as Record<string, unknown>;
    return this.hydrate(row);
  }

  list(botId: string, lifelineKey: string): WorkingStateEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM working_state_entries
         WHERE bot_id = ? AND lifeline_key = ?
         ORDER BY rev ASC`,
      )
      .all(botId, lifelineKey) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  listSinceRev(botId: string, lifelineKey: string, afterRev: number): WorkingStateEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM working_state_entries
         WHERE bot_id = ? AND lifeline_key = ? AND rev > ?
         ORDER BY rev ASC`,
      )
      .all(botId, lifelineKey, afterRev) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  remove(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM working_state_entries WHERE id = ?")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  clearScope(botId: string, lifelineKey: string): number {
    const res = this.db
      .prepare(
        "DELETE FROM working_state_entries WHERE bot_id = ? AND lifeline_key = ?",
      )
      .run(botId, lifelineKey);
    return Number(res.changes ?? 0);
  }
}

export function renderWorkingStateLedger(
  entries: readonly WorkingStateEntry[],
  tag: "working_state" | "working_state_delta" = "working_state",
): string | null {
  if (entries.length === 0) return null;
  const groups: Record<WorkingStateCategory, WorkingStateEntry[]> = {
    correction: [],
    constraint: [],
    open_question: [],
    gap: [],
  };
  for (const e of entries) groups[e.category].push(e);

  const lines: string[] = [`<${tag} count="${entries.length}">`];
  const labels: ReadonlyArray<[WorkingStateCategory, string]> = [
    ["correction", "Recent Corrections"],
    ["constraint", "Active Constraints"],
    ["open_question", "Open Questions / Pending Owner Decisions"],
    ["gap", "Open Gaps / Follow-ups"],
  ];
  for (const [cat, label] of labels) {
    if (groups[cat].length === 0) continue;
    lines.push(`## ${label}`);
    for (const item of groups[cat]) {
      lines.push(`- [${item.id}] ${item.content}`);
    }
  }
  lines.push(`</${tag}>`);
  return lines.join("\n");
}

/**
 * Working State Ledger (`ctx.workingState`):
 * Tracks active corrections, constraints, open questions, and gaps per Bot Lifeline.
 * - Injects ONLY incremental deltas on regular turns (zero overhead when unchanged, preserves KV cache);
 * - Injects the full active ledger into Part N -> Part N+1 Handoff headers via `beforeHandoff`.
 */
export class WorkingStateService extends Service<WorkingStateServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
  };

  readonly store: WorkingStateStore;
  private readonly nowFn: () => number;
  private readonly lastInjectedRevBySession = new Map<string, number>();

  constructor(ctx: Context, config: WorkingStateServiceConfig = {}) {
    super(ctx, "workingState", false);
    this.config = config;
    this.nowFn = config.now ?? Date.now;
    const dbPath =
      config.dbFile === false
        ? ":memory:"
        : config.dbFile
          ? path.resolve(expandHomePath(config.dbFile))
          : path.join(resolveMegrezHome(), "working-state.sqlite");
    this.store = new WorkingStateStore(dbPath);
  }

  protected async start(): Promise<void> {
    this.registerSessionHook();
    await this.registerBotTools();
    logger.info("WorkingStateService ready (ledger + beforeHandoff hook)");
  }

  protected stop(): void {
    this.store.close();
  }

  private registerSessionHook(): void {
    const hook: LifelineSessionHook = {
      id: "working-state:session-hook",
      beforeTurn: (ctx) => {
        const currentRev = this.store.getMaxRev(ctx.bot.id, ctx.lifelineKey);
        if (currentRev === 0) return null;
        const lastRev = this.lastInjectedRevBySession.get(ctx.sessionId) ?? 0;
        if (currentRev <= lastRev) return null;
        const entries =
          lastRev === 0
            ? this.store.list(ctx.bot.id, ctx.lifelineKey)
            : this.store.listSinceRev(ctx.bot.id, ctx.lifelineKey, lastRev);
        this.lastInjectedRevBySession.set(ctx.sessionId, currentRev);
        const block = renderWorkingStateLedger(
          entries,
          lastRev === 0 ? "working_state" : "working_state_delta",
        );
        if (!block) return null;
        return {
          preTurnNotices: [{ source: "working-state", text: block }],
        };
      },
      beforeHandoff: (ctx) => {
        const entries = this.store.list(ctx.bot.id, ctx.lifelineKey);
        return renderWorkingStateLedger(entries, "working_state");
      },
    };
    this.ctx.lifeline.registerSessionHook(this.ctx, hook);
  }

  private async registerBotTools(): Promise<void> {
    const tools = [
      {
        name: "working_state_set",
        description:
          "Record or update an active working-state ledger entry (correction, constraint, open_question, gap) that survives Part handoffs.",
        capability: "general" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["category", "content"],
          properties: {
            id: { type: "string", description: "Optional existing entry ID to update" },
            category: {
              type: "string",
              enum: ["correction", "constraint", "open_question", "gap"],
            },
            content: { type: "string" },
          },
        },
        execute: async (
          args: Record<string, unknown>,
          tctx: { botId?: string; lifelineKey?: string },
        ) => {
          const botId = tctx.botId || "chief";
          const lifelineKey = tctx.lifelineKey || `dm:${botId}`;
          const entry = this.store.upsert(
            {
              id: typeof args.id === "string" ? args.id : undefined,
              botId,
              lifelineKey,
              category: normalizeCategory(args.category),
              content: String(args.content ?? ""),
            },
            this.nowFn(),
          );
          return JSON.stringify({ ok: true, entry }, null, 2);
        },
      },
      {
        name: "working_state_clear",
        description: "Clear one resolved working-state entry by ID, or clear all entries for this session.",
        capability: "general" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            id: { type: "string", description: "Entry ID to remove; omit to clear all entries in this lifeline" },
          },
        },
        execute: async (
          args: Record<string, unknown>,
          tctx: { botId?: string; lifelineKey?: string },
        ) => {
          const id = typeof args.id === "string" ? args.id.trim() : "";
          if (id) {
            return JSON.stringify({ ok: this.store.remove(id), id });
          }
          const botId = tctx.botId || "chief";
          const lifelineKey = tctx.lifelineKey || `dm:${botId}`;
          return JSON.stringify({
            ok: true,
            cleared: this.store.clearScope(botId, lifelineKey),
          });
        },
      },
      {
        name: "working_state_list",
        description: "List all active working-state ledger entries (corrections, constraints, open questions, gaps).",
        capability: "general" as const,
        defaultActive: false,
        parameters: { type: "object", properties: {} },
        execute: async (
          _args: Record<string, unknown>,
          tctx: { botId?: string; lifelineKey?: string },
        ) => {
          const botId = tctx.botId || "chief";
          const lifelineKey = tctx.lifelineKey || `dm:${botId}`;
          return JSON.stringify(
            { items: this.store.list(botId, lifelineKey) },
            null,
            2,
          );
        },
      },
    ];
    for (const tool of tools) {
      await this.ctx.agentTools.registerTool(tool, this.ctx).catch((err) => {
        logger.warn(`Failed to register working_state tool ${tool.name}: ${String(err)}`);
      });
    }
  }
}
