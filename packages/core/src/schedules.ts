import crypto from "node:crypto";
import path from "node:path";

import { Cron } from "croner";
import type { Context } from "cordis";

import { expandHomePath, resolveMegrezHome, type MegrezBotConfig } from "./config.js";
import { isExplicitOwner } from "./agent-plugin.js";
import { Logger, Service } from "./runtime.js";
import {
  ScheduleStore,
  type ScheduleDeliveryMode,
  type ScheduleKind,
  type ScheduleMisfirePolicy,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleRunTriggerKind,
  type ScheduleSessionMode,
} from "./schedule-store.js";
import type { LifelineSessionHook } from "./session-hooks.js";

const logger = new Logger("megrez:schedules");

const MAX_SLEEP_MS = 60_000;
const MAX_SKIP_LATE_MS = 5 * 60_000;
const BOT_BUSY_DEFER_MS = 15_000;
const DEFAULT_TIMEZONE = "Asia/Shanghai";

export const PRIVATE_HANDOFF_OPEN = "<private-notes-from-your-previous-run>";
export const PRIVATE_HANDOFF_CLOSE = "</private-notes-from-your-previous-run>";

export interface ScheduleServiceConfig {
  dbFile?: string | false;
  defaultTimezone?: string;
  /** Disable wall-clock timer (useful for deterministic unit tests calling `tick()`). */
  timer?: boolean;
  now?: () => number;
}

export interface CreateScheduleInput {
  id?: string;
  title?: string;
  kind?: ScheduleKind;
  cron?: string;
  intervalSec?: number;
  runAt?: number;
  timezone?: string;
  enabled?: boolean;
  once?: boolean;
  mode?: "agent" | "text";
  bot?: string;
  sessionMode?: ScheduleSessionMode;
  delivery?: ScheduleDeliveryMode;
  platform?: string;
  channelId?: string;
  isGroup?: boolean;
  prompt: string;
  misfirePolicy?: ScheduleMisfirePolicy;
  timeoutSec?: number;
  maxRetries?: number;
}

export interface UpdateSchedulePatch {
  title?: string;
  kind?: ScheduleKind;
  cron?: string;
  intervalSec?: number | null;
  runAt?: number | null;
  timezone?: string;
  enabled?: boolean;
  once?: boolean;
  mode?: "agent" | "text";
  bot?: string | null;
  sessionMode?: ScheduleSessionMode;
  delivery?: ScheduleDeliveryMode;
  platform?: string | null;
  channelId?: string | null;
  isGroup?: boolean;
  prompt?: string;
  misfirePolicy?: ScheduleMisfirePolicy;
  timeoutSec?: number;
  maxRetries?: number;
}

export interface ScheduleSummaryView extends Omit<ScheduleRecord, "handoffNotes" | "handoffAt"> {
  hostId: string;
  when: string;
  running: boolean;
}

export type ScheduleEventListener = (
  event: "schedules.updated" | "schedules.run.updated",
  payload: Record<string, unknown>,
) => void;

interface ScheduleAttempt {
  triggerKind: ScheduleRunTriggerKind;
  slotKey: string;
  attempt: number;
}

type RunOutcomeClaim =
  | { kind: "report"; title: string; body: string }
  | { kind: "no_news"; reason: string };

function imTarget(job: Pick<ScheduleRecord, "platform" | "channelId" | "isGroup">) {
  const channel = job.channelId ?? "";
  if (job.platform === "qq") {
    const userId = /^private:([0-9]+)$/.exec(channel)?.[1];
    return { isGroup: !userId, userId };
  }
  if (job.platform === "telegram") {
    return { isGroup: channel.startsWith("-"), userId: /^[0-9]+$/.test(channel) ? channel : undefined };
  }
  return { isGroup: job.isGroup, userId: undefined };
}

export function checkTimezone(timezone: string): void {
  const tz = timezone.trim();
  if (!tz || tz.length > 64) {
    throw new Error("timezone must be a valid IANA zone such as Asia/Shanghai");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions();
  } catch {
    throw new Error(`Unknown time zone: ${tz}`);
  }
}

export function formatWallClock(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function describeScheduleSpec(job: Pick<ScheduleRecord, "kind" | "cron" | "intervalSec" | "runAt" | "timezone">): string {
  if (job.kind === "interval" && job.intervalSec) {
    const sec = job.intervalSec;
    if (sec % 3600 === 0) return `Every ${sec / 3600}h`;
    if (sec % 60 === 0) return `Every ${sec / 60}m`;
    return `Every ${sec}s`;
  }
  if (job.kind === "once" && job.runAt) {
    return `Once at ${formatWallClock(job.runAt, job.timezone)}`;
  }
  return job.cron || "Unscheduled";
}

export function computeNextRunAt(
  job: Pick<ScheduleRecord, "kind" | "cron" | "intervalSec" | "runAt" | "timezone" | "enabled" | "once" | "completedAt">,
  afterMs: number,
): number | null {
  if (!job.enabled) return null;
  if (job.once && job.completedAt !== null) return null;
  if (job.kind === "once") {
    if (job.runAt === null || !Number.isFinite(job.runAt)) return null;
    return job.runAt;
  }
  if (job.kind === "interval") {
    const sec = Number(job.intervalSec ?? 0);
    if (!Number.isFinite(sec) || sec < 10) return null;
    return afterMs + Math.round(sec * 1000);
  }
  const expr = job.cron.trim();
  if (!expr) return null;
  const next = new Cron(expr, { timezone: job.timezone }).nextRun(new Date(afterMs));
  return next ? next.getTime() : null;
}

export function validateScheduleSpec(
  spec: Pick<ScheduleRecord, "kind" | "cron" | "intervalSec" | "runAt" | "timezone">,
  nowMs: number,
): void {
  checkTimezone(spec.timezone);
  if (spec.kind === "interval") {
    const sec = Number(spec.intervalSec ?? 0);
    if (!Number.isFinite(sec) || sec < 10) {
      throw new Error("Interval schedule requires intervalSec >= 10");
    }
    return;
  }
  if (spec.kind === "once") {
    if (spec.runAt === null || !Number.isFinite(spec.runAt)) {
      throw new Error("One-shot schedule requires a valid runAt timestamp (epoch ms)");
    }
    return;
  }
  const expr = spec.cron.trim();
  if (!expr) throw new Error("Cron schedule requires a non-empty cron expression");
  const fields = expr.split(/\s+/);
  if (fields.length < 5 || fields.length > 6) {
    throw new Error("Cron expression must have 5 fields (minute hour day-of-month month day-of-week)");
  }
  let next: Date | null;
  try {
    next = new Cron(expr, { timezone: spec.timezone }).nextRun(new Date(nowMs));
  } catch (err) {
    throw new Error(
      `Invalid cron expression "${expr}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!next) {
    throw new Error(`Cron expression "${expr}" has no future occurrence`);
  }
}

/**
 * Pure prompt builder for unattended scheduled turns (inspired by Eta's routines/prompts.ts).
 */
export function buildScheduledRunPrompt(input: {
  job: ScheduleRecord;
  nowMs: number;
  triggerKind: ScheduleRunTriggerKind;
}): string {
  const { job, nowMs, triggerKind } = input;
  const whenText = describeScheduleSpec(job);
  const nowStr = formatWallClock(nowMs, job.timezone);
  const prevStr =
    job.lastRunAt !== null
      ? `The previous run started ${formatWallClock(job.lastRunAt, job.timezone)} (status=${job.lastStatus ?? "unknown"}).`
      : "This automation has not run before.";
  const deliveryRule =
    job.delivery === "im"
      ? `Delivery mode is IM (${job.platform ?? "channel"}:${job.channelId ?? "target"}). Put the exact user-facing message in \`schedule_report(title, body)\` — \`body\` will be sent directly to the IM target.`
      : job.delivery === "silent"
        ? "Delivery mode is silent. Execute the brief, call `schedule_handoff(notes)` if follow-up context is needed, and call `schedule_no_news()` unless something needs attention."
        : "Delivery mode is NSHerdr. Call `schedule_report(title, body)` once with a concise summary for the user, or `schedule_no_news()` if nothing is worth reporting.";

  return [
    `<routine-run id="${job.id}" trigger="${triggerKind}">`,
    `This turn was not started by a human user. You are running automation "${job.title}" (${whenText}, timezone ${job.timezone}) in an isolated routine session. Nobody is watching: do not ask clarifying questions, decide and act with your tools.`,
    `Current time: ${nowStr} (${job.timezone}). ${prevStr}`,
    "",
    "## Automation Brief",
    job.prompt,
    "",
    "## How To End (Two Separate Outputs — Never Mix Them)",
    `1. **For the user** — call \`schedule_report(title, body)\` ONCE, or \`schedule_no_news(reason)\` if nothing is worth the user's time (never both). ${deliveryRule} Never put plans for the next run or private handoff notes inside the report.`,
    "2. **For your next run only** — call `schedule_handoff(notes)` to save private context for the NEXT run (pending checks, cursors, dispatched task IDs). Only the next run reads it; the user never sees it.",
    "",
    "## Private Notes From Previous Run",
    PRIVATE_HANDOFF_OPEN,
    job.handoffNotes
      ? `(written ${job.handoffAt ? formatWallClock(job.handoffAt, job.timezone) : "previously"})\n${job.handoffNotes}`
      : "(none)",
    PRIVATE_HANDOFF_CLOSE,
    "</routine-run>",
  ].join("\n");
}

function slugifyId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const suffix = crypto.randomBytes(3).toString("hex");
  return base ? `${base}-${suffix}` : `job-${suffix}`;
}

/**
 * Per-host persistent Automation & Cron Scheduler (`ctx.schedules`).
 * Uses `croner` + SQLite (`~/.megrez/cron.sqlite`), registers composable SessionHooks
 * on `ctx.lifeline`, exposes deferred Bot management tools on `ctx.agentTools`, and pushes
 * live `schedules.updated` / `schedules.run.updated` events to HerdrBridge clients.
 */
export class ScheduleService extends Service<ScheduleServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["team", "federation", "health", "outbox"],
  };

  readonly store: ScheduleStore;
  readonly defaultTimezone: string;
  private readonly nowFn: () => number;
  private readonly timed: boolean;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly activeJobs = new Map<string, Promise<unknown>>();
  private readonly runClaims = new Map<number, RunOutcomeClaim>();
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly listeners = new Set<ScheduleEventListener>();

  constructor(ctx: Context, config: ScheduleServiceConfig = {}) {
    super(ctx, "schedules", false);
    this.config = config;
    this.defaultTimezone =
      config.defaultTimezone ||
      process.env.MEGREZ_TIMEZONE ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      DEFAULT_TIMEZONE;
    this.nowFn = config.now ?? Date.now;
    this.timed = config.timer ?? true;

    const dbPath =
      config.dbFile === false
        ? ":memory:"
        : config.dbFile
          ? path.resolve(expandHomePath(config.dbFile))
          : path.join(resolveMegrezHome(), "schedules.sqlite");
    this.store = new ScheduleStore(dbPath);
  }

  private getHostId(): string {
    return this.ctx.federation?.hostId ?? "local";
  }

  onEvent(listener: ScheduleEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitEvent(
    event: "schedules.updated" | "schedules.run.updated",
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

  toSummaryView(job: ScheduleRecord): ScheduleSummaryView {
    const { handoffNotes: _hn, handoffAt: _ha, ...rest } = job;
    return {
      ...rest,
      hostId: this.getHostId(),
      when: describeScheduleSpec(job),
      running: this.activeJobs.has(job.id),
    };
  }

  listSummaries(opts?: { includeDisabled?: boolean }): ScheduleSummaryView[] {
    return this.store.listJobs(opts).map((j) => this.toSummaryView(j));
  }

  getSummary(id: string): ScheduleSummaryView | null {
    const job = this.store.getJob(id);
    return job ? this.toSummaryView(job) : null;
  }

  listRuns(jobId: string, limit = 20): ScheduleRunRecord[] {
    return this.store.listRuns(jobId, limit);
  }

  protected async start(): Promise<void> {
    const recovered = this.store.recoverInterruptedRuns(this.nowFn());
    if (recovered > 0) {
      logger.warn(`Recovered ${recovered} interrupted schedule run(s) from previous process`);
    }

    // Recompute missing nextRunAt for enabled jobs on startup without firing stale slots prematurely.
    const now = this.nowFn();
    for (const job of this.store.listJobs({ includeDisabled: false })) {
      if (job.nextRunAt === null) {
        const next = computeNextRunAt(job, now);
        if (next !== null) {
          this.store.upsertJob({ ...job, nextRunAt: next, updatedAt: now });
        }
      }
    }

    this.registerSessionHooks();
    await this.registerBotTools();

    this.running = true;
    this.tick();

    const total = this.store.listJobs({ includeDisabled: true }).length;
    const enabled = this.store.listJobs({ includeDisabled: false }).length;
    logger.info(`ScheduleService ready (tz=${this.defaultTimezone} jobs=${enabled}/${total})`);
  }

  protected async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
    await Promise.allSettled(this.activeJobs.values());
    this.store.close();
  }

  private registerSessionHooks(): void {
    const hook: LifelineSessionHook = {
      id: "schedules:session-hook",
      beforeTurn: (ctx) => {
        // 1. Scheduled run turn: inject Eta-style <routine-run> framing + private handoff notes
        //    and enable per-run `schedule_handoff` / `schedule_no_news` tools.
        if (ctx.triggerSource === "schedule" && ctx.scheduleId) {
          const job = this.store.getJob(ctx.scheduleId);
          if (!job) return null;
          const run = ctx.scheduleRunId ? this.store.getRun(ctx.scheduleRunId) : null;
          return {
            transformInput: () =>
              buildScheduledRunPrompt({
                job,
                nowMs: this.nowFn(),
                triggerKind: run?.triggerKind ?? "schedule",
              }),
            extraEnabledTools: ["schedule_report", "schedule_handoff", "schedule_no_news"],
          };
        }

        // 2. Normal user/DM turn: keep private per-run tools disabled, and inject a compact
        //    <automations_status> prompt section ONLY when this host has enabled or failing jobs.
        const all = this.store.listJobs({ includeDisabled: true });
        const enabled = all.filter((j) => j.enabled && !(j.once && j.completedAt !== null));
        const attention = all.filter(
          (j) => j.lastStatus === "needs_attention" || j.lastStatus === "error",
        );
        if (enabled.length === 0 && attention.length === 0) {
          return {
            extraDisabledTools: ["schedule_report", "schedule_handoff", "schedule_no_news"],
          };
        }

        const lines: string[] = [
          `<automations_status host="${this.getHostId()}" active="${enabled.length}" attention="${attention.length}">`,
        ];
        for (const job of attention.slice(0, 5)) {
          lines.push(
            `- [ATTENTION] ${job.title} (id=${job.id}, bot=${job.bot ?? "default"}, status=${job.lastStatus}, failures=${job.consecutiveFailures}${job.lastError ? `, error=${job.lastError.slice(0, 120)}` : ""})`,
          );
        }
        for (const job of enabled.slice(0, 6)) {
          if (attention.some((a) => a.id === job.id)) continue;
          const next = job.nextRunAt
            ? formatWallClock(job.nextRunAt, job.timezone)
            : "unscheduled";
          lines.push(
            `- [ACTIVE] ${job.title} (id=${job.id}, ${describeScheduleSpec(job)}, bot=${job.bot ?? "default"}, next=${next})`,
          );
        }
        lines.push("</automations_status>");

        return {
          promptSections: [
            {
              id: "automations-status",
              order: 86,
              content: lines.join("\n"),
            },
          ],
          extraDisabledTools: ["schedule_report", "schedule_handoff", "schedule_no_news"],
        };
      },
    };

    this.ctx.lifeline.registerSessionHook(this.ctx, hook);
  }

  private async registerBotTools(): Promise<void> {
    const tools = [
      {
        name: "schedule_list",
        description: "List scheduled automation jobs on this Megrez host (cron, interval, once).",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            all: { type: "boolean", description: "Include paused/disabled jobs (default true)" },
          },
        },
        execute: async (args: Record<string, unknown>) =>
          JSON.stringify(
            {
              host_id: this.getHostId(),
              items: this.listSummaries({ includeDisabled: args.all !== false }),
            },
            null,
            2,
          ),
      },
      {
        name: "schedule_create",
        description: "Create a scheduled automation job (cron, interval, or once) on this host.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["title", "prompt"],
          properties: {
            title: { type: "string" },
            prompt: { type: "string" },
            kind: { type: "string", enum: ["cron", "interval", "once"] },
            cron: { type: "string", description: "5-field cron expression when kind=cron" },
            intervalSec: { type: "number", description: "Interval in seconds (>=10) when kind=interval" },
            runAt: { type: "number", description: "Epoch ms when kind=once" },
            timezone: { type: "string", description: "IANA timezone e.g. Asia/Shanghai" },
            bot: { type: "string", description: "Target bot ID on this host" },
            sessionMode: { type: "string", enum: ["lifeline", "isolated"] },
            delivery: { type: "string", enum: ["herdr", "im", "silent"] },
            enabled: { type: "boolean" },
            misfirePolicy: { type: "string", enum: ["fire_once", "skip"] },
            timeoutSec: { type: "number" },
            maxRetries: { type: "number" },
          },
        },
        execute: async (args: Record<string, unknown>, toolCtx: { botId?: string }) => {
          const item = this.createJob({
            ...(args as unknown as CreateScheduleInput),
            bot: typeof args.bot === "string" ? args.bot : toolCtx.botId,
          });
          return JSON.stringify({ ok: true, item }, null, 2);
        },
      },
      {
        name: "schedule_update",
        description: "Update an existing automation job (pause/resume, reschedule, edit prompt, etc.).",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            prompt: { type: "string" },
            kind: { type: "string", enum: ["cron", "interval", "once"] },
            cron: { type: "string" },
            intervalSec: { type: "number" },
            runAt: { type: "number" },
            timezone: { type: "string" },
            enabled: { type: "boolean" },
            bot: { type: "string" },
            sessionMode: { type: "string", enum: ["lifeline", "isolated"] },
            delivery: { type: "string", enum: ["herdr", "im", "silent"] },
            misfirePolicy: { type: "string", enum: ["fire_once", "skip"] },
          },
        },
        execute: async (args: Record<string, unknown>) => {
          const id = String(args.id || "").trim();
          const { id: _id, ...patch } = args;
          const item = this.updateJob(id, patch as UpdateSchedulePatch);
          return JSON.stringify({ ok: true, item }, null, 2);
        },
      },
      {
        name: "schedule_delete",
        description: "Delete a scheduled automation job and its run history.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        execute: async (args: Record<string, unknown>) => {
          const deleted = this.deleteJob(String(args.id || "").trim());
          return JSON.stringify({ ok: deleted });
        },
      },
      {
        name: "schedule_run",
        description: "Trigger an automation job immediately.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        execute: async (args: Record<string, unknown>) => {
          const res = await this.runNow(String(args.id || "").trim());
          return JSON.stringify(res, null, 2);
        },
      },
      {
        name: "schedule_runs",
        description: "Inspect recent execution history for an automation job.",
        capability: "host" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string" },
            limit: { type: "number" },
          },
        },
        execute: async (args: Record<string, unknown>) =>
          JSON.stringify(
            {
              id: String(args.id || ""),
              runs: this.listRuns(String(args.id || ""), Number(args.limit ?? 20)),
            },
            null,
            2,
          ),
      },
      {
        name: "schedule_report",
        description:
          "Send this automation run's user-facing report (call once, or call schedule_no_news instead — never both). Never put private next-run handoff notes here.",
        capability: "general" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["title", "body"],
          properties: {
            title: { type: "string", description: "Short headline for the user" },
            body: { type: "string", description: "User-facing report or IM message body" },
          },
        },
        execute: async (args: Record<string, unknown>, toolCtx: { scheduleRunId?: number }) => {
          if (!toolCtx.scheduleRunId) {
            return {
              text: "schedule_report can only be called inside a scheduled automation run.",
              isError: true,
            };
          }
          const title = String(args.title ?? "").trim();
          const body = String(args.body ?? "").trim();
          if (!title || !body) {
            return { text: "schedule_report requires non-empty title and body.", isError: true };
          }
          const existing = this.runClaims.get(toolCtx.scheduleRunId);
          if (existing) {
            return {
              text: `This run already recorded ${existing.kind}; call schedule_report or schedule_no_news only once.`,
              isError: true,
            };
          }
          this.runClaims.set(toolCtx.scheduleRunId, { kind: "report", title, body });
          return JSON.stringify({
            ok: true,
            recorded: "report",
            title,
            note: "Report recorded. Call schedule_handoff if needed for the next run, then end your turn.",
          });
        },
      },
      {
        name: "schedule_handoff",
        description:
          "Save private handoff notes for the next run of the active automation (never shown directly to users).",
        capability: "general" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          required: ["notes"],
          properties: {
            notes: { type: "string", description: "Private context for the next run" },
          },
        },
        execute: async (args: Record<string, unknown>, toolCtx: { scheduleId?: string }) => {
          if (!toolCtx.scheduleId) {
            return {
              text: "schedule_handoff can only be called inside a scheduled automation run.",
              isError: true,
            };
          }
          const notes = String(args.notes ?? "");
          this.store.saveHandoff(toolCtx.scheduleId, notes, this.nowFn());
          return JSON.stringify({ ok: true, savedChars: notes.trim().length });
        },
      },
      {
        name: "schedule_no_news",
        description:
          "Mark the active automation run as skipped/no-news when there is nothing worth reporting (mutually exclusive with schedule_report).",
        capability: "general" as const,
        defaultActive: false,
        parameters: {
          type: "object",
          properties: {
            reason: { type: "string", description: "Brief reason why nothing needed reporting" },
          },
        },
        execute: async (args: Record<string, unknown>, toolCtx: { scheduleRunId?: number }) => {
          if (!toolCtx.scheduleRunId) {
            return {
              text: "schedule_no_news can only be called inside a scheduled automation run.",
              isError: true,
            };
          }
          const existing = this.runClaims.get(toolCtx.scheduleRunId);
          if (existing) {
            return {
              text: `This run already recorded ${existing.kind}; cannot call schedule_no_news as well.`,
              isError: true,
            };
          }
          const reason = String(args.reason ?? "No news").trim() || "No news";
          this.runClaims.set(toolCtx.scheduleRunId, { kind: "no_news", reason });
          return JSON.stringify({ ok: true, status: "skipped", reason });
        },
      },
    ];

    for (const tool of tools) {
      await this.ctx.agentTools.registerTool(tool, this.ctx).catch((err) => {
        logger.warn(`Failed to register schedule tool ${tool.name}: ${String(err)}`);
      });
    }
  }

  private broadcastJobsUpdated(reason: string, jobId?: string): void {
    this.emitEvent("schedules.updated", {
      host_id: this.getHostId(),
      reason,
      ...(jobId ? { id: jobId } : {}),
      items: this.listSummaries({ includeDisabled: true }),
    });
    // Also refresh Control Plane heartbeat so /v1/fleet reflects latest schedule summary.
    void this.ctx.federation?.sendControlPlaneHeartbeat().catch(() => undefined);
  }

  createJob(input: CreateScheduleInput): ScheduleSummaryView {
    const now = this.nowFn();
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new Error("Automation prompt is required");

    const kind: ScheduleKind =
      input.kind === "interval" || input.kind === "once" ? input.kind : "cron";
    const title = String(input.title ?? "").trim() || prompt.slice(0, 48);
    const id = String(input.id ?? "").trim() || slugifyId(title);
    const timezone = String(input.timezone ?? "").trim() || this.defaultTimezone;
    const cron = kind === "cron" ? String(input.cron ?? "").trim() : "";
    const intervalSec =
      kind === "interval" && input.intervalSec !== undefined
        ? Math.round(Number(input.intervalSec))
        : null;
    const runAt =
      kind === "once" && input.runAt !== undefined ? Math.round(Number(input.runAt)) : null;

    validateScheduleSpec({ kind, cron, intervalSec, runAt, timezone }, now);

    const enabled = input.enabled !== false;
    const once = Boolean(input.once) || kind === "once";
    const delivery: ScheduleDeliveryMode =
      input.delivery === "im" || input.delivery === "silent" ? input.delivery : "herdr";
    // Always isolate scheduled runs into `schedule:<jobId>` (Eta pattern): never inject fake user prompts into human DM sessions.
    const sessionMode: ScheduleSessionMode = "isolated";
    const misfirePolicy: ScheduleMisfirePolicy =
      input.misfirePolicy === "skip" ? "skip" : "fire_once";

    const draft: ScheduleRecord = {
      id,
      title,
      source: "runtime",
      kind,
      cron,
      intervalSec,
      runAt,
      timezone,
      enabled,
      once,
      mode: input.mode === "text" ? "text" : "agent",
      bot: input.bot?.trim() || null,
      sessionMode,
      delivery,
      platform: input.platform?.trim() || null,
      channelId: input.channelId?.trim() || null,
      isGroup: Boolean(input.isGroup),
      prompt,
      misfirePolicy,
      timeoutSec: Math.max(10, Math.min(3600, Number(input.timeoutSec ?? 180) || 180)),
      maxRetries: Math.max(0, Math.min(5, Number(input.maxRetries ?? 2) || 0)),
      nextRunAt: null,
      deferReason: null,
      consecutiveFailures: 0,
      completedAt: null,
      lastRunAt: null,
      lastStatus: null,
      lastError: null,
      lastOutput: null,
      handoffNotes: null,
      handoffAt: null,
      updatedAt: now,
    };
    if (delivery === "im") draft.isGroup = imTarget(draft).isGroup;
    draft.nextRunAt = computeNextRunAt(draft, now);

    if (this.store.getJob(id)) throw new Error(`Schedule "${id}" already exists`);
    const saved = this.store.upsertJob(draft);
    this.broadcastJobsUpdated("created", saved.id);
    this.rescheduleClock();
    return this.toSummaryView(saved);
  }

  updateJob(id: string, patch: UpdateSchedulePatch): ScheduleSummaryView {
    const existing = this.store.getJob(id);
    if (!existing) throw new Error(`Schedule "${id}" not found`);
    const now = this.nowFn();

    const kind: ScheduleKind =
      patch.kind === "cron" || patch.kind === "interval" || patch.kind === "once"
        ? patch.kind
        : existing.kind;
    const timezone =
      patch.timezone !== undefined
        ? String(patch.timezone).trim() || this.defaultTimezone
        : existing.timezone;
    const cron =
      patch.cron !== undefined
        ? String(patch.cron).trim()
        : kind === "cron"
          ? existing.cron
          : "";
    const intervalSec =
      patch.intervalSec !== undefined
        ? patch.intervalSec === null
          ? null
          : Math.round(Number(patch.intervalSec))
        : kind === "interval"
          ? existing.intervalSec
          : null;
    const runAt =
      patch.runAt !== undefined
        ? patch.runAt === null
          ? null
          : Math.round(Number(patch.runAt))
        : kind === "once"
          ? existing.runAt
          : null;

    validateScheduleSpec({ kind, cron, intervalSec, runAt, timezone }, now);

    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
    const once =
      patch.once !== undefined
        ? Boolean(patch.once)
        : kind === "once"
          ? true
          : existing.once;
    const resetCompleted =
      (runAt !== null && runAt !== existing.runAt) ||
      (patch.enabled === true && existing.completedAt !== null);

    const next: ScheduleRecord = {
      ...existing,
      title:
        patch.title !== undefined
          ? String(patch.title).trim() || existing.title
          : existing.title,
      kind,
      cron,
      intervalSec,
      runAt,
      timezone,
      enabled,
      once,
      mode:
        patch.mode === "text" || patch.mode === "agent" ? patch.mode : existing.mode,
      bot:
        patch.bot !== undefined
          ? patch.bot
            ? String(patch.bot).trim()
            : null
          : existing.bot,
      sessionMode: "isolated",
      delivery:
        patch.delivery === "herdr" || patch.delivery === "im" || patch.delivery === "silent"
          ? patch.delivery
          : existing.delivery,
      platform:
        patch.platform !== undefined
          ? patch.platform
            ? String(patch.platform).trim()
            : null
          : existing.platform,
      channelId:
        patch.channelId !== undefined
          ? patch.channelId
            ? String(patch.channelId).trim()
            : null
          : existing.channelId,
      isGroup: patch.isGroup !== undefined ? Boolean(patch.isGroup) : existing.isGroup,
      prompt:
        patch.prompt !== undefined
          ? String(patch.prompt).trim() || existing.prompt
          : existing.prompt,
      misfirePolicy:
        patch.misfirePolicy === "skip" || patch.misfirePolicy === "fire_once"
          ? patch.misfirePolicy
          : existing.misfirePolicy,
      timeoutSec:
        patch.timeoutSec !== undefined
          ? Math.max(10, Math.min(3600, Number(patch.timeoutSec) || 180))
          : existing.timeoutSec,
      maxRetries:
        patch.maxRetries !== undefined
          ? Math.max(0, Math.min(5, Number(patch.maxRetries) || 0))
          : existing.maxRetries,
      completedAt: resetCompleted ? null : existing.completedAt,
      deferReason: enabled ? existing.deferReason : null,
      updatedAt: now,
    };

    if (next.delivery === "im") next.isGroup = imTarget(next).isGroup;
    const scheduleChanged =
      next.kind !== existing.kind ||
      next.cron !== existing.cron ||
      next.intervalSec !== existing.intervalSec ||
      next.runAt !== existing.runAt ||
      next.timezone !== existing.timezone ||
      next.enabled !== existing.enabled ||
      resetCompleted;
    if (scheduleChanged) {
      next.nextRunAt = computeNextRunAt(next, now);
    }

    const saved = this.store.upsertJob(next);
    if (scheduleChanged || !next.enabled || next.bot !== existing.bot || next.prompt !== existing.prompt) {
      this.cancelRetry(id);
    }
    this.broadcastJobsUpdated("updated", saved.id);
    this.rescheduleClock();
    return this.toSummaryView(saved);
  }

  private cancelRetry(id: string): void {
    clearTimeout(this.retryTimers.get(id));
    this.retryTimers.delete(id);
  }

  deleteJob(id: string): boolean {
    if (this.activeJobs.has(id)) throw new Error(`Schedule "${id}" is running`);
    this.cancelRetry(id);
    const ok = this.store.deleteJob(id);
    if (ok) {
      this.broadcastJobsUpdated("deleted", id);
      this.rescheduleClock();
    }
    return ok;
  }

  /**
   * Adaptive single-process clock (inspired by Eta's Scheduler.tick):
   * evaluates due jobs from persistent `nextRunAt`, respects `misfirePolicy`,
   * never double-starts an already running job, and sleeps at most 60s.
   */
  tick(): string[] {
    const now = this.nowFn();
    const started: string[] = [];
    const jobs = this.store.listJobs({ includeDisabled: false });

    for (const job of jobs) {
      if (job.once && job.completedAt !== null) continue;
      if (job.nextRunAt === null) {
        const computed = computeNextRunAt(job, now);
        if (computed !== null) {
          this.store.upsertJob({ ...job, nextRunAt: computed, updatedAt: now });
        }
        continue;
      }
      if (job.nextRunAt > now) continue;

      const dueAt = job.nextRunAt;
      const lateness = now - dueAt;

      // Always advance nextRunAt before launching so a slow run never re-triggers the same slot.
      const followingRunAt = job.once ? null : computeNextRunAt(job, now);
      if (this.activeJobs.has(job.id)) {
        this.store.upsertJob({ ...job, nextRunAt: followingRunAt, updatedAt: now });
        continue;
      }

      if (job.misfirePolicy === "skip" && lateness > MAX_SKIP_LATE_MS) {
        const slotKey = `slot:${dueAt}`;
        const run = this.store.startRun({
          jobId: job.id,
          slotKey,
          attempt: 1,
          triggerKind: "schedule",
          startedAt: now,
        });
        this.store.finishRun(run.id, {
          status: "skipped",
          finishedAt: now,
          outputPreview: `Skipped misfired slot (${Math.round(lateness / 1000)}s late)`,
        });
        this.store.upsertJob({
          ...job,
          nextRunAt: followingRunAt,
          completedAt: job.once ? now : job.completedAt,
          lastRunAt: now,
          lastStatus: "skipped",
          updatedAt: now,
        });
        this.broadcastJobsUpdated("skipped", job.id);
        continue;
      }

      const targetBot = this.resolveTargetBot(job);
      if (targetBot && this.ctx.lifeline.isBusy(`schedule:${job.id}`)) {
        this.store.upsertJob({
          ...job,
          deferReason: "bot_busy",
          nextRunAt: now + BOT_BUSY_DEFER_MS,
          updatedAt: now,
        });
        this.broadcastJobsUpdated("deferred", job.id);
        continue;
      }

      this.store.upsertJob({
        ...job,
        deferReason: null,
        nextRunAt: followingRunAt,
        updatedAt: now,
      });

      started.push(job.id);
      void this.executeJob(job.id, {
        triggerKind: "schedule",
        slotKey: `slot:${dueAt}`,
        attempt: 1,
      }).catch((err) => {
        logger.warn(`Scheduled job ${job.id} failed unexpectedly: ${String(err)}`);
      });
    }

    this.rescheduleClock();
    return started;
  }

  private rescheduleClock(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.running || !this.timed) return;
    const now = this.nowFn();
    let soonest = Infinity;
    for (const job of this.store.listJobs({ includeDisabled: false })) {
      if (job.nextRunAt !== null && job.nextRunAt < soonest) {
        soonest = job.nextRunAt;
      }
    }
    const wait = Math.min(MAX_SLEEP_MS, Math.max(250, soonest - now));
    this.timer = setTimeout(() => {
      try {
        this.tick();
      } catch (err) {
        logger.warn(`Schedule clock tick error: ${String(err)}`);
        this.rescheduleClock();
      }
    }, wait);
    this.timer.unref?.();
  }

  private resolveTargetBot(job: ScheduleRecord): MegrezBotConfig | null {
    const team = this.ctx.team;
    if (job.bot) {
      const hit = team?.getBot(job.bot);
      if (hit) return hit;
    }
    return team?.getDefaultBot() ?? team?.listBots()[0] ?? null;
  }

  async runNow(id: string): Promise<{
    ok: boolean;
    status: string;
    preview?: string;
    error?: string;
    items: ScheduleSummaryView[];
  }> {
    if (!this.running) throw new Error("Schedule service stopped");
    const job = this.store.getJob(id);
    if (!job) throw new Error(`Schedule "${id}" not found`);
    if (this.activeJobs.has(id)) {
      return {
        ok: false,
        status: "running",
        error: "Automation is already running",
        items: this.listSummaries({ includeDisabled: true }),
      };
    }
    const outcome = await this.executeJob(id, {
      triggerKind: "manual",
      slotKey: `manual:${this.nowFn()}`,
      attempt: 1,
    });
    return {
      ...outcome,
      items: this.running ? this.listSummaries({ includeDisabled: true }) : [],
    };
  }

  private executeJob(jobId: string, opts: ScheduleAttempt) {
    this.cancelRetry(jobId);
    const run = Promise.resolve().then(() => this.runJob(jobId, opts)).finally(() => {
      if (this.activeJobs.get(jobId) === run) this.activeJobs.delete(jobId);
    });
    this.activeJobs.set(jobId, run);
    return run;
  }

  private async runJob(
    jobId: string,
    opts: ScheduleAttempt,
  ): Promise<{ ok: boolean; status: string; preview?: string; error?: string }> {
    const job = this.store.getJob(jobId);
    if (!job) return { ok: false, status: "error", error: `Schedule "${jobId}" not found` };

    const startedAt = this.nowFn();
    const run = this.store.startRun({
      jobId: job.id,
      slotKey: opts.slotKey,
      attempt: opts.attempt,
      triggerKind: opts.triggerKind,
      startedAt,
    });
    this.emitEvent("schedules.run.updated", {
      host_id: this.getHostId(),
      job_id: job.id,
      run,
    });
    this.broadcastJobsUpdated("running", job.id);

    const bot = this.resolveTargetBot(job);
    if (!bot) {
      const errMsg = job.bot
        ? `Target bot "${job.bot}" not found on host "${this.getHostId()}"`
        : `No bot configured on host "${this.getHostId()}"`;
      return this.settleJobRun(job.id, run.id, {
        status: "error",
        error: errMsg,
        attempt: opts.attempt,
        slotKey: opts.slotKey,
      });
    }

    // Always run automations in their own isolated session (Eta pattern), never forging a user message in `dm:<botId>`.
    const lifelineKey = `schedule:${job.id}`;
    const timeoutMs = Math.max(10_000, job.timeoutSec * 1000);
    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      void this.ctx.lifeline
        .stopTurn(lifelineKey, { clearQueue: false })
        .catch(() => undefined);
    }, timeoutMs);

    try {
      if (job.mode === "text") {
        clearTimeout(timeoutHandle);
        const textOut = job.prompt.trim();
        if (job.delivery === "im" && job.platform && job.channelId && textOut) {
          const adapterBot = this.ctx.bots?.find(
            (b) => b.platform === job.platform && b.isActive,
          );
          if (!adapterBot) {
            return this.settleJobRun(job.id, run.id, {
              status: "error",
              error: `No active IM adapter bot for platform "${job.platform}"`,
              preview: textOut.slice(0, 600),
              output: textOut,
              attempt: opts.attempt,
              slotKey: opts.slotKey,
            });
          }
          await adapterBot.sendMessage(job.channelId, textOut);
        }
        return this.settleJobRun(job.id, run.id, {
          status: "ok",
          preview: textOut.slice(0, 600),
          output: textOut,
          attempt: opts.attempt,
          slotKey: opts.slotKey,
        });
      }

      const botModelSel = this.ctx.lifeline.getModelSelection(`dm:${bot.id}`);
      const botEffort = this.ctx.lifeline.getReasoningEffort(`dm:${bot.id}`);
      const target = job.delivery === "im" ? imTarget(job) : null;
      const res = await this.ctx.lifeline.sendTurn({
        lifelineKey,
        bot,
        isMainBot: this.ctx.team?.isMainBot(bot.id) ?? false,
        isGroup: target?.isGroup ?? false,
        platform: job.delivery === "im" && job.platform ? job.platform : "schedule",
        channelId:
          job.delivery === "im" && job.channelId ? job.channelId : `schedule:${job.id}`,
        userId: "schedule",
        userName: `Automation: ${job.title}`,
        isOwner: !target || Boolean(target.userId && job.platform &&
          isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, job.platform, target.userId)),
        input: job.prompt,
        ...(botModelSel?.provider ? { provider: botModelSel.provider } : {}),
        ...(botModelSel?.model ? { model: botModelSel.model } : {}),
        ...(botEffort ? { reasoningEffort: botEffort } : {}),
        triggerSource: "schedule",
        scheduleId: job.id,
        scheduleRunId: run.id,
      });

      clearTimeout(timeoutHandle);

      if (timedOut) {
        return this.settleJobRun(job.id, run.id, {
          status: "error",
          error: `Timed out after ${job.timeoutSec}s`,
          attempt: opts.attempt,
          slotKey: opts.slotKey,
        });
      }

      if (res.error) {
        return this.settleJobRun(job.id, run.id, {
          status: "error",
          error: res.error,
          preview: res.text.slice(0, 600),
          output: res.text,
          attempt: opts.attempt,
          slotKey: opts.slotKey,
        });
      }

      const claim = this.runClaims.get(run.id);
      if (claim?.kind === "no_news") {
        this.runClaims.delete(run.id);
        return this.settleJobRun(job.id, run.id, {
          status: "skipped",
          preview: claim.reason.slice(0, 600),
          output: claim.reason,
          attempt: opts.attempt,
          slotKey: opts.slotKey,
        });
      }

      const reportTitle = claim?.kind === "report" ? claim.title : job.title;
      const reportBody = (claim?.kind === "report" ? claim.body : res.text).trim();

      if (reportBody) {
        if (this.ctx.outbox) {
          const outboxRec = await this.ctx.outbox.publish({
            id: `sched:${job.id}:${run.id}`,
            botId: bot.id,
            kind: "schedule_report",
            level: job.delivery === "silent" ? "L0" : "L1",
            title: reportTitle,
            body: reportBody,
            sourceId: `${job.id}:${run.id}`,
            delivery: job.delivery,
            platform: job.platform,
            channelId: job.channelId,
          });
          if (job.delivery === "im" && outboxRec.imStatus === "failed") {
            return this.settleJobRun(job.id, run.id, {
              status: "error",
              error: outboxRec.imError ?? `IM delivery failed for platform "${job.platform}"`,
              reportTitle,
              preview: reportBody.slice(0, 600),
              output: reportBody,
              attempt: opts.attempt,
              slotKey: opts.slotKey,
            });
          }
        } else if (job.delivery === "im" && job.platform && job.channelId) {
          const adapterBot = this.ctx.bots?.find(
            (b) => b.platform === job.platform && b.isActive,
          );
          if (!adapterBot) {
            return this.settleJobRun(job.id, run.id, {
              status: "error",
              error: `No active IM adapter bot for platform "${job.platform}"`,
              reportTitle,
              preview: reportBody.slice(0, 600),
              output: reportBody,
              attempt: opts.attempt,
              slotKey: opts.slotKey,
            });
          }
          await adapterBot.sendMessage(job.channelId, reportBody);
        }
      }

      return this.settleJobRun(job.id, run.id, {
        status: "ok",
        reportTitle,
        preview: reportBody.slice(0, 600),
        output: reportBody,
        attempt: opts.attempt,
        slotKey: opts.slotKey,
      });
    } catch (err) {
      clearTimeout(timeoutHandle);
      return this.settleJobRun(job.id, run.id, {
        status: "error",
        error: err instanceof Error ? err.message : String(err),
        attempt: opts.attempt,
        slotKey: opts.slotKey,
      });
    }
  }

  private settleJobRun(
    jobId: string,
    runId: number,
    outcome: {
      status: "ok" | "skipped" | "error";
      reportTitle?: string;
      preview?: string;
      output?: string;
      error?: string;
      attempt: number;
      slotKey: string;
    },
  ): { ok: boolean; status: string; title?: string; preview?: string; error?: string } {
    this.activeJobs.delete(jobId);
    this.runClaims.delete(runId);

    const finishedAt = this.nowFn();
    const run = this.store.finishRun(runId, {
      status: outcome.status,
      finishedAt,
      error: outcome.error ?? null,
      reportTitle: outcome.reportTitle ?? null,
      outputPreview: outcome.preview ?? null,
      output: outcome.output ?? outcome.preview ?? null,
    });

    const latest = this.store.getJob(jobId);
    if (latest) {
      const failures =
        outcome.status === "error" ? latest.consecutiveFailures + 1 : 0;
      const lastStatus =
        outcome.status === "error" && failures >= 2
          ? "needs_attention"
          : outcome.status;
      const completedAt =
        latest.once && outcome.status !== "error"
          ? finishedAt
          : latest.completedAt;
      const updated = this.store.upsertJob({
        ...latest,
        consecutiveFailures: failures,
        deferReason: null,
        completedAt,
        nextRunAt: completedAt !== null ? null : latest.nextRunAt,
        lastRunAt: finishedAt,
        lastStatus,
        lastError: outcome.status === "error" ? (outcome.error ?? "Run failed") : null,
        lastOutput: outcome.preview ?? latest.lastOutput,
        updatedAt: finishedAt,
      });

      if (lastStatus === "needs_attention" && this.ctx.outbox) {
        const targetBotId = updated.bot ?? this.ctx.team?.getDefaultBot()?.id ?? "chief";
        void this.ctx.outbox
          .publish({
            id: `sched-alert:${updated.id}:${runId}`,
            botId: targetBotId,
            kind: "alert",
            level: "L2",
            title: `Automation "${updated.title}" needs attention`,
            body: `Failed ${failures} times in a row: ${outcome.error ?? "unknown error"}`,
            sourceId: `${updated.id}:${runId}`,
            delivery: "herdr",
          })
          .catch(() => undefined);
      }

      // Schedule bounded exponential backoff retry on error if retries remain.
      if (
        outcome.status === "error" &&
        updated.enabled &&
        this.running &&
        this.timed &&
        outcome.attempt <= updated.maxRetries
      ) {
        const delayMs = Math.min(300_000, 15_000 * 2 ** (outcome.attempt - 1));
        const handle = setTimeout(() => {
          if (this.retryTimers.get(jobId) !== handle) return;
          this.retryTimers.delete(jobId);
          if (!this.running || this.activeJobs.has(jobId) || !this.store.getJob(jobId)?.enabled) return;
          void this.executeJob(jobId, {
            triggerKind: "retry",
            slotKey: outcome.slotKey,
            attempt: outcome.attempt + 1,
          }).catch(() => undefined);
        }, delayMs);
        handle.unref?.();
        this.retryTimers.set(jobId, handle);
      }
    }

    if (run) {
      this.emitEvent("schedules.run.updated", {
        host_id: this.getHostId(),
        job_id: jobId,
        run,
      });
    }
    this.broadcastJobsUpdated(outcome.status, jobId);
    this.rescheduleClock();

    return {
      ok: outcome.status !== "error",
      status: outcome.status,
      ...(outcome.reportTitle ? { title: outcome.reportTitle } : {}),
      ...(outcome.preview ? { preview: outcome.preview } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  }
}
