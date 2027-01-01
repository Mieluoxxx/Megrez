import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ScheduleKind = "cron" | "interval" | "once";
export type ScheduleDeliveryMode = "herdr" | "im" | "silent";
export type ScheduleSessionMode = "isolated";
export type ScheduleMisfirePolicy = "fire_once" | "skip";
export type ScheduleRunTriggerKind = "schedule" | "manual" | "retry";
export type ScheduleRunStatus = "running" | "ok" | "skipped" | "error";
export type ScheduleDeliveryStatus = "sent" | "failed" | "unknown";

export interface ScheduleRecord {
  id: string;
  title: string;
  source: "config" | "runtime";
  kind: ScheduleKind;
  cron: string;
  intervalSec: number | null;
  runAt: number | null;
  timezone: string;
  enabled: boolean;
  once: boolean;
  mode: "agent" | "text";
  bot: string | null;
  botUuid: string | null;
  sessionMode: ScheduleSessionMode;
  delivery: ScheduleDeliveryMode;
  platform: string | null;
  channelId: string | null;
  accountId: string | null;
  threadId: string | null;
  isGroup: boolean;
  prompt: string;
  misfirePolicy: ScheduleMisfirePolicy;
  timeoutSec: number;
  maxRetries: number;
  nextRunAt: number | null;
  deferReason: string | null;
  consecutiveFailures: number;
  completedAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
  lastOutput: string | null;
  handoffNotes: string | null;
  handoffAt: number | null;
  updatedAt: number;
}

export interface ScheduleRunRecord {
  id: number;
  jobId: string;
  slotKey: string;
  attempt: number;
  triggerKind: ScheduleRunTriggerKind;
  startedAt: number;
  finishedAt: number | null;
  status: ScheduleRunStatus;
  error: string | null;
  reportTitle: string | null;
  outputPreview: string | null;
  output: string | null;
  deliveryStatus: ScheduleDeliveryStatus | null;
  deliveryError: string | null;
}

export const INTERRUPTED_RUN_ERROR =
  "The gateway restarted before this run finished.";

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

export class ScheduleStore {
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
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'runtime',
        kind TEXT NOT NULL DEFAULT 'cron',
        cron TEXT NOT NULL DEFAULT '',
        interval_sec INTEGER,
        run_at INTEGER,
        timezone TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        once INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'agent',
        bot TEXT,
        bot_uuid TEXT,
        session_mode TEXT NOT NULL DEFAULT 'isolated',
        delivery TEXT NOT NULL DEFAULT 'herdr',
        platform TEXT,
        channel_id TEXT,
        account_id TEXT,
        thread_id TEXT,
        is_group INTEGER NOT NULL DEFAULT 0,
        prompt TEXT NOT NULL,
        misfire_policy TEXT NOT NULL DEFAULT 'fire_once',
        timeout_sec INTEGER NOT NULL DEFAULT 180,
        max_retries INTEGER NOT NULL DEFAULT 2,
        next_run_at INTEGER,
        defer_reason TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        last_output TEXT,
        handoff_notes TEXT,
        handoff_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedule_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        slot_key TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        trigger_kind TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL,
        error TEXT,
        report_title TEXT,
        output_preview TEXT,
        output TEXT,
        delivery_status TEXT,
        delivery_error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_schedule_runs_job_started
        ON schedule_runs(job_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_slot
        ON schedule_runs(job_id, slot_key, status);
    `);

    const jobCols = this.db
      .prepare("PRAGMA table_info(schedules)")
      .all() as Array<{ name?: string }>;
    if (!jobCols.some((c) => c.name === "bot_uuid")) {
      this.db.exec("ALTER TABLE schedules ADD COLUMN bot_uuid TEXT;");
    }
    if (!jobCols.some((c) => c.name === "account_id")) {
      this.db.exec("ALTER TABLE schedules ADD COLUMN account_id TEXT;");
    }
    if (!jobCols.some((c) => c.name === "thread_id")) {
      this.db.exec("ALTER TABLE schedules ADD COLUMN thread_id TEXT;");
    }
    const runCols = this.db
      .prepare("PRAGMA table_info(schedule_runs)")
      .all() as Array<{ name?: string }>;
    if (!runCols.some((c) => c.name === "output")) {
      this.db.exec("ALTER TABLE schedule_runs ADD COLUMN output TEXT;");
    }
    if (!runCols.some((c) => c.name === "delivery_status")) {
      this.db.exec("ALTER TABLE schedule_runs ADD COLUMN delivery_status TEXT;");
    }
    if (!runCols.some((c) => c.name === "delivery_error")) {
      this.db.exec("ALTER TABLE schedule_runs ADD COLUMN delivery_error TEXT;");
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

  /**
   * Startup recovery (learned from Eta's store.recover): any run left `running`
   * when the previous process exited is settled as `error` so no job stays stuck.
   */
  recoverInterruptedRuns(now = Date.now()): number {
    const running = this.db
      .prepare("SELECT id, job_id FROM schedule_runs WHERE status = 'running'")
      .all() as Array<{ id: number; job_id: string }>;
    if (running.length === 0) return 0;
    this.db
      .prepare(
        `UPDATE schedule_runs
         SET status = 'error', finished_at = ?, error = COALESCE(error, ?)
         WHERE status = 'running'`,
      )
      .run(now, INTERRUPTED_RUN_ERROR);
    const affectedJobs = new Set(running.map((r) => String(r.job_id)));
    for (const jobId of affectedJobs) {
      this.db
        .prepare(
          `UPDATE schedules
           SET last_status = CASE WHEN last_status = 'running' THEN 'error' ELSE last_status END,
               last_error = COALESCE(last_error, ?),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(INTERRUPTED_RUN_ERROR, now, jobId);
    }
    return running.length;
  }

  private hydrateJob(row: Record<string, unknown>): ScheduleRecord {
    const kindRaw = String(row.kind || "cron");
    const kind: ScheduleKind =
      kindRaw === "interval" || kindRaw === "once" ? kindRaw : "cron";
    const deliveryRaw = String(row.delivery || "herdr");
    const delivery: ScheduleDeliveryMode =
      deliveryRaw === "im" || deliveryRaw === "silent" ? deliveryRaw : "herdr";
    const sessionMode: ScheduleSessionMode = "isolated";
    const misfirePolicy: ScheduleMisfirePolicy =
      row.misfire_policy === "skip" ? "skip" : "fire_once";
    return {
      id: String(row.id),
      title: String(row.title || row.id),
      source: row.source === "config" ? "config" : "runtime",
      kind,
      cron: String(row.cron || ""),
      intervalSec: toOptNumber(row.interval_sec),
      runAt: toOptNumber(row.run_at),
      timezone: String(row.timezone || "Asia/Shanghai"),
      enabled: Number(row.enabled ?? 1) !== 0,
      once: Number(row.once ?? 0) !== 0 || kind === "once",
      mode: row.mode === "text" ? "text" : "agent",
      bot: toOptString(row.bot),
      botUuid: toOptString(row.bot_uuid),
      sessionMode,
      delivery,
      platform: toOptString(row.platform),
      channelId: toOptString(row.channel_id),
      accountId: toOptString(row.account_id),
      threadId: toOptString(row.thread_id),
      isGroup: Number(row.is_group ?? 0) !== 0,
      prompt: String(row.prompt || ""),
      misfirePolicy,
      timeoutSec: Math.max(10, Number(row.timeout_sec ?? 180) || 180),
      maxRetries: Math.max(0, Math.min(5, Number(row.max_retries ?? 2) || 0)),
      nextRunAt: toOptNumber(row.next_run_at),
      deferReason: toOptString(row.defer_reason),
      consecutiveFailures: Math.max(0, Number(row.consecutive_failures ?? 0) || 0),
      completedAt: toOptNumber(row.completed_at),
      lastRunAt: toOptNumber(row.last_run_at),
      lastStatus: toOptString(row.last_status),
      lastError: toOptString(row.last_error),
      lastOutput: toOptString(row.last_output),
      handoffNotes: toOptString(row.handoff_notes),
      handoffAt: toOptNumber(row.handoff_at),
      updatedAt: Number(row.updated_at ?? Date.now()),
    };
  }

  private hydrateRun(row: Record<string, unknown>): ScheduleRunRecord {
    const trigRaw = String(row.trigger_kind || "schedule");
    const triggerKind: ScheduleRunTriggerKind =
      trigRaw === "manual" || trigRaw === "retry" ? trigRaw : "schedule";
    const statusRaw = String(row.status || "ok");
    const status: ScheduleRunStatus =
      statusRaw === "running" ||
      statusRaw === "skipped" ||
      statusRaw === "error"
        ? statusRaw
        : "ok";
    return {
      id: Number(row.id),
      jobId: String(row.job_id),
      slotKey: String(row.slot_key || ""),
      attempt: Math.max(1, Number(row.attempt ?? 1)),
      triggerKind,
      startedAt: Number(row.started_at ?? 0),
      finishedAt: toOptNumber(row.finished_at),
      status,
      error: toOptString(row.error),
      reportTitle: toOptString(row.report_title),
      outputPreview: toOptString(row.output_preview),
      output: toOptString(row.output),
      deliveryStatus: (() => {
        const raw = toOptString(row.delivery_status);
        return raw === "sent" || raw === "failed" || raw === "unknown" ? raw : null;
      })(),
      deliveryError: toOptString(row.delivery_error),
    };
  }

  listJobs(opts?: { includeDisabled?: boolean }): ScheduleRecord[] {
    const includeDisabled = opts?.includeDisabled !== false;
    const rows = (
      includeDisabled
        ? this.db.prepare("SELECT * FROM schedules ORDER BY updated_at DESC, id ASC").all()
        : this.db
            .prepare("SELECT * FROM schedules WHERE enabled = 1 ORDER BY next_run_at ASC, id ASC")
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateJob(r));
  }

  getJob(id: string): ScheduleRecord | null {
    const row = this.db
      .prepare("SELECT * FROM schedules WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.hydrateJob(row) : null;
  }

  upsertJob(job: ScheduleRecord): ScheduleRecord {
    this.db
      .prepare(
        `INSERT INTO schedules (
          id, title, source, kind, cron, interval_sec, run_at, timezone,
          enabled, once, mode, bot, bot_uuid, session_mode, delivery, platform, channel_id,
          account_id, thread_id, is_group, prompt, misfire_policy, timeout_sec, max_retries,
          next_run_at, defer_reason, consecutive_failures, completed_at,
          last_run_at, last_status, last_error, last_output,
          handoff_notes, handoff_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          source = excluded.source,
          kind = excluded.kind,
          cron = excluded.cron,
          interval_sec = excluded.interval_sec,
          run_at = excluded.run_at,
          timezone = excluded.timezone,
          enabled = excluded.enabled,
          once = excluded.once,
          mode = excluded.mode,
          bot = excluded.bot,
          bot_uuid = excluded.bot_uuid,
          session_mode = excluded.session_mode,
          delivery = excluded.delivery,
          platform = excluded.platform,
          channel_id = excluded.channel_id,
          account_id = excluded.account_id,
          thread_id = excluded.thread_id,
          is_group = excluded.is_group,
          prompt = excluded.prompt,
          misfire_policy = excluded.misfire_policy,
          timeout_sec = excluded.timeout_sec,
          max_retries = excluded.max_retries,
          next_run_at = excluded.next_run_at,
          defer_reason = excluded.defer_reason,
          consecutive_failures = excluded.consecutive_failures,
          completed_at = excluded.completed_at,
          last_run_at = excluded.last_run_at,
          last_status = excluded.last_status,
          last_error = excluded.last_error,
          last_output = excluded.last_output,
          handoff_notes = excluded.handoff_notes,
          handoff_at = excluded.handoff_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        job.id,
        job.title,
        job.source,
        job.kind,
        job.cron,
        job.intervalSec,
        job.runAt,
        job.timezone,
        job.enabled ? 1 : 0,
        job.once ? 1 : 0,
        job.mode,
        job.bot,
        job.botUuid,
        job.sessionMode,
        job.delivery,
        job.platform,
        job.channelId,
        job.accountId,
        job.threadId,
        job.isGroup ? 1 : 0,
        job.prompt,
        job.misfirePolicy,
        job.timeoutSec,
        job.maxRetries,
        job.nextRunAt,
        job.deferReason,
        job.consecutiveFailures,
        job.completedAt,
        job.lastRunAt,
        job.lastStatus,
        job.lastError,
        job.lastOutput,
        job.handoffNotes,
        job.handoffAt,
        job.updatedAt,
      );
    return this.getJob(job.id)!;
  }

  deleteJob(id: string): boolean {
    this.db.prepare("DELETE FROM schedule_runs WHERE job_id = ?").run(id);
    const res = this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  saveHandoff(jobId: string, notes: string, now = Date.now()): void {
    const trimmed = notes.trim().slice(0, 8_000);
    this.db
      .prepare(
        `UPDATE schedules SET handoff_notes = ?, handoff_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(trimmed || null, trimmed ? now : null, now, jobId);
  }

  startRun(input: {
    jobId: string;
    slotKey: string;
    attempt: number;
    triggerKind: ScheduleRunTriggerKind;
    startedAt?: number;
  }): ScheduleRunRecord {
    const startedAt = input.startedAt ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO schedule_runs (job_id, slot_key, attempt, trigger_kind, started_at, status)
         VALUES (?, ?, ?, ?, ?, 'running')`,
      )
      .run(input.jobId, input.slotKey, input.attempt, input.triggerKind, startedAt);
    const id = Number(res.lastInsertRowid);
    return this.getRun(id)!;
  }

  finishRun(
    runId: number,
    patch: {
      status: Exclude<ScheduleRunStatus, "running">;
      finishedAt?: number;
      error?: string | null;
      reportTitle?: string | null;
      outputPreview?: string | null;
      output?: string | null;
      deliveryStatus?: ScheduleDeliveryStatus | null;
      deliveryError?: string | null;
    },
  ): ScheduleRunRecord | null {
    const finishedAt = patch.finishedAt ?? Date.now();
    const fullOutput = patch.output ? patch.output.slice(0, 65_536) : null;
    const preview = patch.outputPreview
      ? patch.outputPreview.slice(0, 600)
      : fullOutput
        ? fullOutput.slice(0, 600)
        : null;
    this.db
      .prepare(
        `UPDATE schedule_runs
         SET status = ?, finished_at = ?, error = ?, report_title = ?, output_preview = ?, output = ?,
             delivery_status = ?, delivery_error = ?
         WHERE id = ?`,
      )
      .run(
        patch.status,
        finishedAt,
        patch.error ? patch.error.slice(0, 4_000) : null,
        patch.reportTitle ? patch.reportTitle.slice(0, 200) : null,
        preview,
        fullOutput,
        patch.deliveryStatus ?? null,
        patch.deliveryError ? patch.deliveryError.slice(0, 1_000) : null,
        runId,
      );
    return this.getRun(runId);
  }

  getRun(runId: number): ScheduleRunRecord | null {
    const row = this.db
      .prepare("SELECT * FROM schedule_runs WHERE id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.hydrateRun(row) : null;
  }

  listRuns(jobId: string, limit = 20): ScheduleRunRecord[] {
    const capped = Math.max(1, Math.min(100, Math.floor(limit || 20)));
    const rows = this.db
      .prepare(
        `SELECT * FROM schedule_runs
         WHERE job_id = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?`,
      )
      .all(jobId, capped) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateRun(r));
  }
}
