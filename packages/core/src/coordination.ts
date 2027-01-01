import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkEvent } from "./work/protocol.js";
import { parseWorkEvent, workEventKey } from "./work/protocol.js";
import {
  deriveRemoteCancelEvent,
  deriveRemoteEvent,
  deriveRemoteSubmitEvent,
  ensureRemoteLedgerSchema,
  insertRemoteAttemptClaim,
  insertRemoteNoticeClaim,
  isRemoteEventConfirmed,
  isRemoteWorkReceived,
  listRecoverableRemoteWorkIds,
  listRemotePendingWorkIds,
  markRemoteNoticeNotified,
  readRemoteWorkMeta,
  recordRemoteEventConfirm,
  remoteAttemptClaimed,
  writeRemoteWorkMeta,
} from "./work/ledger.js";

export type WorkStatus =
  | "open"
  | "waiting_ask"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed";

export type WorkAttemptStatus =
  | "running"
  | "waiting_ask"
  | "answered"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed";

export interface WorkAttemptRecord {
  id: string;
  workId: string;
  seq: number;
  status: WorkAttemptStatus;
  question: string | null;
  answer: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WorkReplyTarget {
  platform: string;
  accountId: string;
  channelId: string;
}

export interface DelegatedWorkRecord {
  id: string;
  batchId: string;
  attemptId?: string;
  attemptSeq?: number;
  callerBotId: string;
  calleeBotId: string;
  callerUuid?: string;
  calleeUuid?: string;
  callerHost?: string;
  calleeHost?: string;
  remoteRole?: "origin" | "executor";
  remoteReceived?: boolean;
  replyTarget?: WorkReplyTarget;
  callerLifelineKey: string;
  goal: string;
  deliverTo: "me" | "user";
  status: WorkStatus;
  askCount: number;
  question: string | null;
  answer: string | null;
  resultText: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  settledAtMs: number | null;
}

export interface BotNoteRecord {
  id: string;
  targetBotId: string;
  fromBotId: string;
  note: string;
  createdAtMs: number;
}

export interface TeamGroupRecord {
  id: string;
  platform: string;
  channelId: string;
  name: string;
  memberCount: number | null;
  defaultBotId: string | null;
  updatedAtMs: number;
}

const MAX_ASK_BACK_ROUNDS = 2;

function sameUuidValue(left: string | undefined, right: string | undefined): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export class CoordinationStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly workChangeListeners = new Set<(work: DelegatedWorkRecord) => void>();

  onWorkChange(cb: (work: DelegatedWorkRecord) => void): () => void {
    this.workChangeListeners.add(cb);
    return () => {
      this.workChangeListeners.delete(cb);
    };
  }

  private emitWorkChange(work: DelegatedWorkRecord | null | undefined): void {
    if (!work || this.workChangeListeners.size === 0) return;
    for (const cb of this.workChangeListeners) {
      try {
        cb(work);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS coord_seq (
        name TEXT PRIMARY KEY,
        val INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS works (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        caller_bot_id TEXT NOT NULL,
        callee_bot_id TEXT NOT NULL,
        caller_lifeline_key TEXT NOT NULL,
        goal TEXT NOT NULL,
        deliver_to TEXT NOT NULL DEFAULT 'me',
        status TEXT NOT NULL DEFAULT 'open',
        ask_count INTEGER NOT NULL DEFAULT 0,
        question TEXT,
        answer TEXT,
        result_text TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_works_callee_status
        ON works(callee_bot_id, status);
      CREATE INDEX IF NOT EXISTS idx_works_caller_batch
        ON works(caller_bot_id, batch_id);

      CREATE TABLE IF NOT EXISTS work_attempts (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        question TEXT,
        answer TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_work_attempts_work
        ON work_attempts(work_id, seq);

      CREATE TABLE IF NOT EXISTS work_targets (
        work_id TEXT PRIMARY KEY,
        caller_uuid TEXT,
        callee_uuid TEXT,
        reply_platform TEXT,
        reply_account_id TEXT,
        reply_channel_id TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_notes (
        id TEXT PRIMARY KEY,
        target_bot_id TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        note TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_notes_target_consumed
        ON bot_notes(target_bot_id, consumed, created_at);

      CREATE TABLE IF NOT EXISTS team_bots (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_groups (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        name TEXT NOT NULL,
        member_count INTEGER,
        default_bot_id TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    ensureRemoteLedgerSchema(this.db);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private nextWorkId(): string {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT val FROM coord_seq WHERE name = 'work'")
        .get() as { val?: number } | undefined;
      const next = (row?.val ?? 0) + 1;
      this.db
        .prepare(
          "INSERT INTO coord_seq(name, val) VALUES('work', ?) ON CONFLICT(name) DO UPDATE SET val = excluded.val",
        )
        .run(next);
      this.db.exec("COMMIT");
      return `W${next}`;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private mapAttempt(row: Record<string, unknown>): WorkAttemptRecord {
    return {
      id: String(row.id),
      workId: String(row.work_id),
      seq: Number(row.seq ?? 0),
      status: String(row.status) as WorkAttemptStatus,
      question: typeof row.question === "string" ? row.question : null,
      answer: typeof row.answer === "string" ? row.answer : null,
      createdAtMs: Number(row.created_at),
      updatedAtMs: Number(row.updated_at),
    };
  }

  private getLatestAttempt(workId: string): WorkAttemptRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM work_attempts WHERE work_id = ? ORDER BY seq DESC LIMIT 1")
      .get(workId) as Record<string, unknown> | undefined;
    return row ? this.mapAttempt(row) : undefined;
  }

  private getAttempt(workId: string, attemptId: string): WorkAttemptRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM work_attempts WHERE work_id = ? AND id = ?")
      .get(workId, attemptId) as Record<string, unknown> | undefined;
    return row ? this.mapAttempt(row) : undefined;
  }

  private createAttempt(
    workId: string,
    seq: number,
    status: WorkAttemptStatus = "running",
    question: string | null = null,
  ): WorkAttemptRecord {
    const id = `${workId}-A${seq}`;
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO work_attempts(id, work_id, seq, status, question, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, workId, seq, status, question, now, now);
    return {
      id,
      workId,
      seq,
      status,
      question,
      answer: null,
      createdAtMs: now,
      updatedAtMs: now,
    };
  }

  private mapWork(row: Record<string, unknown>): DelegatedWorkRecord {
    const workId = String(row.id);
    const attempt = this.getLatestAttempt(workId);
    const target = this.db
      .prepare("SELECT * FROM work_targets WHERE work_id = ?")
      .get(workId) as Record<string, unknown> | undefined;
    const callerUuid =
      typeof target?.caller_uuid === "string" && target.caller_uuid.trim()
        ? target.caller_uuid.trim()
        : undefined;
    const calleeUuid =
      typeof target?.callee_uuid === "string" && target.callee_uuid.trim()
        ? target.callee_uuid.trim()
        : undefined;
    const replyPlatform =
      typeof target?.reply_platform === "string" ? target.reply_platform : "";
    const replyAccountId =
      typeof target?.reply_account_id === "string" ? target.reply_account_id : "";
    const replyChannelId =
      typeof target?.reply_channel_id === "string" ? target.reply_channel_id : "";
    const replyTarget =
      replyPlatform && replyAccountId && replyChannelId.trim()
        ? {
            platform: replyPlatform,
            accountId: replyAccountId,
            channelId: replyChannelId,
          }
        : undefined;
    const remoteMeta = readRemoteWorkMeta(this.db, workId);
    const record: DelegatedWorkRecord = {
      id: workId,
      batchId: String(row.batch_id),
      ...(attempt ? { attemptId: attempt.id, attemptSeq: attempt.seq } : {}),
      callerBotId: String(row.caller_bot_id),
      calleeBotId: String(row.callee_bot_id),
      ...(callerUuid ? { callerUuid } : {}),
      ...(calleeUuid ? { calleeUuid } : {}),
      ...(remoteMeta?.callerHost ? { callerHost: remoteMeta.callerHost } : {}),
      ...(remoteMeta?.calleeHost ? { calleeHost: remoteMeta.calleeHost } : {}),
      ...(remoteMeta?.remoteRole ? { remoteRole: remoteMeta.remoteRole } : {}),
      ...(replyTarget ? { replyTarget } : {}),
      callerLifelineKey: String(row.caller_lifeline_key),
      goal: String(row.goal),
      deliverTo: row.deliver_to === "user" ? "user" : "me",
      status: String(row.status) as WorkStatus,
      askCount: Number(row.ask_count ?? 0),
      question: typeof row.question === "string" ? row.question : null,
      answer: typeof row.answer === "string" ? row.answer : null,
      resultText: typeof row.result_text === "string" ? row.result_text : null,
      createdAtMs: Number(row.created_at),
      updatedAtMs: Number(row.updated_at),
      settledAtMs:
        typeof row.settled_at === "number" ? row.settled_at : null,
    };
    if (record.remoteRole) {
      record.remoteReceived = isRemoteWorkReceived(this.db, record);
    }
    return record;
  }

  /** Detect directed delegation cycle (callee -> ... -> caller) over open/waiting works */
  wouldCreateCycle(callerBotId: string, calleeBotId: string): boolean {
    if (callerBotId === calleeBotId) return true;
    const activeRows = this.db
      .prepare(
        "SELECT w.caller_bot_id AS caller_bot_id, w.callee_bot_id AS callee_bot_id FROM works w LEFT JOIN work_remote_meta m ON m.work_id = w.id WHERE w.status IN ('open', 'waiting_ask', 'cancelling') AND w.deliver_to = 'me' AND m.remote_role IS NULL",
      )
      .all() as Array<{ caller_bot_id: string; callee_bot_id: string }>;

    const adj = new Map<string, string[]>();
    for (const r of activeRows) {
      const list = adj.get(r.caller_bot_id) ?? [];
      list.push(r.callee_bot_id);
      adj.set(r.caller_bot_id, list);
    }

    const visited = new Set<string>();
    const stack = [calleeBotId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === callerBotId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) {
        stack.push(next);
      }
    }
    return false;
  }

  createWork(opts: {
    batchId?: string;
    callerBotId: string;
    calleeBotId: string;
    callerLifelineKey: string;
    goal: string;
    deliverTo?: "me" | "user";
    callerUuid?: string;
    calleeUuid?: string;
    callerHost?: string;
    calleeHost?: string;
    replyTarget?: WorkReplyTarget;
  }): DelegatedWorkRecord {
    const callerBotId = opts.callerBotId.trim();
    const calleeBotId = opts.calleeBotId.trim();
    const callerLifelineKey = opts.callerLifelineKey.trim();
    if (!callerBotId || !calleeBotId) {
      throw new Error("Work requires caller and callee Bot ids.");
    }
    if (!callerLifelineKey) {
      throw new Error("Work requires a trusted caller lifeline key.");
    }
    const isHcWork = calleeBotId.startsWith("hc:");
    const callerUuid = typeof opts.callerUuid === "string" ? opts.callerUuid.trim() : "";
    const calleeUuid = typeof opts.calleeUuid === "string" ? opts.calleeUuid.trim() : "";
    if (!isHcWork) {
      if (!callerUuid) throw new Error("Work requires caller Bot UUID.");
      if (!calleeUuid) throw new Error("Work requires callee Bot UUID.");
    } else if (calleeUuid) {
      throw new Error("HC work cannot bind a Bot UUID as callee.");
    }
    const callerHost = typeof opts.callerHost === "string" ? opts.callerHost.trim() : "";
    const calleeHost = typeof opts.calleeHost === "string" ? opts.calleeHost.trim() : "";
    if (!isHcWork && (callerHost === "") !== (calleeHost === "")) {
      throw new Error("Remote work requires both caller and callee hosts.");
    }
    const hasHosts = !isHcWork && callerHost !== "" && calleeHost !== "";
    const isRemoteOrigin = hasHosts && callerHost !== calleeHost;
    let replyTarget: WorkReplyTarget | undefined;
    if (opts.replyTarget) {
      const platform = opts.replyTarget.platform.trim();
      const accountId = opts.replyTarget.accountId.trim();
      const channelId = opts.replyTarget.channelId;
      if (!platform || !accountId || !channelId.trim()) {
        throw new Error("Work reply target is incomplete.");
      }
      replyTarget = { platform, accountId, channelId };
    }
    const id = isRemoteOrigin ? "W" + randomUUID() : this.nextWorkId();
    const now = Date.now();
    const batchId = opts.batchId ?? id;
    const deliverTo = opts.deliverTo === "user" ? "user" : "me";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO works (id, batch_id, caller_bot_id, callee_bot_id, caller_lifeline_key, goal, deliver_to, status, ask_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)",
        )
        .run(
          id,
          batchId,
          callerBotId,
          calleeBotId,
          callerLifelineKey,
          opts.goal,
          deliverTo,
          now,
          now,
        );
      this.db
        .prepare(
          "INSERT INTO work_targets (work_id, caller_uuid, callee_uuid, reply_platform, reply_account_id, reply_channel_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          callerUuid || null,
          isHcWork ? null : calleeUuid || null,
          replyTarget ? replyTarget.platform : null,
          replyTarget ? replyTarget.accountId : null,
          replyTarget ? replyTarget.channelId : null,
          now,
        );
      this.createAttempt(id, 1, "running");
      if (hasHosts) {
        if (isRemoteOrigin) {
          writeRemoteWorkMeta(this.db, {
            workId: id,
            callerHost,
            calleeHost,
            remoteRole: "origin",
          });
        } else {
          writeRemoteWorkMeta(this.db, { workId: id, callerHost, calleeHost });
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getWork(id)!;
  }

  getWork(id: string): DelegatedWorkRecord | null {
    const row = this.db
      .prepare("SELECT * FROM works WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWork(row) : null;
  }

  listOpenWorksForBot(calleeBotId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT w.* FROM works w LEFT JOIN work_remote_meta m ON m.work_id = w.id WHERE w.callee_bot_id = ? AND w.status IN ('open', 'waiting_ask', 'cancelling') AND (m.remote_role IS NULL OR m.remote_role != 'origin') ORDER BY w.created_at ASC",
      )
      .all(calleeBotId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listOpenWorksByCaller(callerBotId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT w.* FROM works w LEFT JOIN work_remote_meta m ON m.work_id = w.id WHERE w.caller_bot_id = ? AND w.status IN ('open', 'waiting_ask', 'cancelling') AND (m.remote_role IS NULL OR m.remote_role != 'executor') ORDER BY w.created_at ASC",
      )
      .all(callerBotId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listAllOpenWorks(): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM works WHERE status IN ('open', 'waiting_ask', 'cancelling') ORDER BY created_at ASC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listBatchWorks(batchId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM works WHERE batch_id = ? ORDER BY created_at ASC")
      .all(batchId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  markWaitingAsk(
    workId: string,
    question: string,
    attemptId: string,
  ): { ok: true; work: DelegatedWorkRecord } | { ok: false; error: string } {
    if (!attemptId) {
      return { ok: false, error: `Work ${workId} requires an exact attempt id.` };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workId);
      if (!work) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: `Work ${workId} not found.` };
      }
      if (work.status !== "open") {
        this.db.exec("ROLLBACK");
        return { ok: false, error: `Work ${workId} is not open (status=${work.status}).` };
      }
      if (work.askCount >= MAX_ASK_BACK_ROUNDS) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} has already reached the maximum of ${MAX_ASK_BACK_ROUNDS} ask_back rounds. Finish with your best effort or report the blocker clearly.`,
        };
      }
      const latest = this.getLatestAttempt(workId);
      if (!latest || latest.id !== attemptId) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attemptId} is not current.`,
        };
      }
      if (latest.status !== "running") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attemptId} is not running (status=${latest.status}).`,
        };
      }
      const now = Date.now();
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = 'waiting_ask', ask_count = ask_count + 1, question = ?, updated_at = ? WHERE id = ? AND status = 'open' AND ask_count = ?",
        )
        .run(question, now, workId, work.askCount);
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = 'waiting_ask', question = ?, updated_at = ? WHERE id = ? AND work_id = ? AND status = 'running'",
        )
        .run(question, now, attemptId, workId);
      if (work.remoteRole === "origin") {
        const waitingWork = this.getWork(workId);
        if (waitingWork) {
          const submitEvent = deriveRemoteSubmitEvent(waitingWork);
          if (submitEvent) {
            recordRemoteEventConfirm(
              this.db,
              workEventKey(submitEvent),
              submitEvent.workId,
              submitEvent.attemptId,
              submitEvent.kind,
            );
          }
        }
      }
      if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attemptId} changed before ask_back.`,
        };
      }
      this.db.exec("COMMIT");
      const updated = this.getWork(workId);
      if (!updated) {
        return { ok: false, error: `Work ${workId} not found.` };
      }
      this.emitWorkChange(updated);
      return { ok: true, work: updated };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  answerAsk(
    workId: string,
    answer: string,
    attemptId: string,
  ): { ok: true; work: DelegatedWorkRecord } | { ok: false; error: string } {
    if (!attemptId) {
      return { ok: false, error: `Work ${workId} requires an exact attempt id.` };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workId);
      if (!work) {
        this.db.exec("ROLLBACK");
        return { ok: false, error: `Work ${workId} not found.` };
      }
      if (work.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} is not waiting for an answer (status=${work.status}).`,
        };
      }
      const attempt = this.getAttempt(workId, attemptId);
      if (!attempt || attempt.id !== work.attemptId) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attemptId} is not waiting for an answer.`,
        };
      }
      if (attempt.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attempt.id} is not waiting for an answer (status=${attempt.status}).`,
        };
      }
      const now = Date.now();
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = 'open', answer = ?, updated_at = ? WHERE id = ? AND status = 'waiting_ask'",
        )
        .run(answer, now, workId);
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = 'answered', answer = ?, updated_at = ? WHERE id = ? AND work_id = ? AND status = 'waiting_ask'",
        )
        .run(answer, now, attemptId, workId);
      if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          error: `Work ${workId} attempt ${attempt.id} changed before answer.`,
        };
      }
      this.createAttempt(workId, attempt.seq + 1, "running");
      this.db.exec("COMMIT");
      const updated = this.getWork(workId);
      if (!updated) {
        return { ok: false, error: `Work ${workId} not found.` };
      }
      this.emitWorkChange(updated);
      return { ok: true, work: updated };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  revertWaitingAsk(
    workId: string,
    attemptId: string,
  ): { ok: boolean; work: DelegatedWorkRecord | null; error?: string } {
    if (!attemptId) {
      return { ok: false, work: this.getWork(workId), error: "Exact attempt id is required." };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workId);
      if (!work) {
        this.db.exec("ROLLBACK");
        return { ok: false, work: null, error: `Work ${workId} not found.` };
      }
      if (work.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          work,
          error: `Work ${workId} is not waiting for an answer (status=${work.status}).`,
        };
      }
      const attempt = this.getAttempt(workId, attemptId);
      if (!attempt || attempt.id !== work.attemptId || attempt.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          work,
          error: `Work ${workId} attempt ${attemptId} is not waiting for an answer.`,
        };
      }
      const now = Date.now();
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = 'open', ask_count = CASE WHEN ask_count > 0 THEN ask_count - 1 ELSE 0 END, question = NULL, updated_at = ? WHERE id = ? AND status = 'waiting_ask'",
        )
        .run(now, workId);
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = 'running', question = NULL, updated_at = ? WHERE id = ? AND work_id = ? AND status = 'waiting_ask'",
        )
        .run(now, attemptId, workId);
      if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, work, error: `Work ${workId} changed before ask rollback.` };
      }
      this.db.exec("COMMIT");
      const updated = this.getWork(workId);
      if (!updated) {
        return { ok: false, work: null, error: `Work ${workId} not found.` };
      }
      this.emitWorkChange(updated);
      return { ok: true, work: updated };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  beginWorkCancellation(
    workId: string,
    attemptId: string,
    reason?: string,
  ): {
    locked: boolean;
    cancelled: boolean;
    work: DelegatedWorkRecord | null;
    error?: string;
  } {
    const id = workId.trim();
    const attemptKey = attemptId.trim();
    if (!id || !attemptKey) {
      return {
        locked: false,
        cancelled: false,
        work: null,
        error: "Work cancellation requires exact work and attempt ids.",
      };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getWork(id);
      if (!existing) {
        this.db.exec("ROLLBACK");
        return { locked: false, cancelled: false, work: null, error: `Work ${id} not found.` };
      }
      if (existing.status === "cancelled" && existing.attemptId === attemptKey) {
        this.db.exec("ROLLBACK");
        return { locked: false, cancelled: true, work: existing };
      }
      if (existing.status === "completed" || existing.status === "failed") {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} is already ${existing.status}.`,
        };
      }
      if (existing.attemptId !== attemptKey) {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} attempt ${attemptKey} is not current.`,
        };
      }
      const attempt = this.getAttempt(id, attemptKey);
      if (!attempt) {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} attempt ${attemptKey} not found.`,
        };
      }
      const now = Date.now();
      if (existing.status === "cancelling") {
        if (attempt.status === "cancelling") {
          this.db.exec("ROLLBACK");
          return { locked: true, cancelled: false, work: existing };
        }
        if (attempt.status !== "running" && attempt.status !== "waiting_ask") {
          this.db.exec("ROLLBACK");
          return {
            locked: false,
            cancelled: false,
            work: existing,
            error: `Work ${id} attempt ${attemptKey} cannot be locked for cancellation (status=${attempt.status}).`,
          };
        }
        const repair = this.db
          .prepare(
            "UPDATE work_attempts SET status = 'cancelling', updated_at = ? WHERE id = ? AND work_id = ? AND status = ?",
          )
          .run(now, attemptKey, id, attempt.status);
        if (Number(repair.changes ?? 0) !== 1) {
          this.db.exec("ROLLBACK");
          return {
            locked: false,
            cancelled: false,
            work: existing,
            error: `Work ${id} attempt ${attemptKey} changed before cancellation lock.`,
          };
        }
        this.db.exec("COMMIT");
        const updated = this.getWork(id);
        if (updated) this.emitWorkChange(updated);
        return { locked: true, cancelled: false, work: updated };
      }
      if (existing.status !== "open" && existing.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} cannot be cancelled from status ${existing.status}.`,
        };
      }
      if (attempt.status !== "running" && attempt.status !== "waiting_ask") {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} attempt ${attemptKey} cannot be locked for cancellation (status=${attempt.status}).`,
        };
      }
      const reasonValue = reason ?? null;
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = 'cancelling', result_text = CASE WHEN ? IS NOT NULL THEN ? ELSE result_text END, updated_at = ? WHERE id = ? AND status = ?",
        )
        .run(reasonValue, reasonValue, now, id, existing.status);
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = 'cancelling', updated_at = ? WHERE id = ? AND work_id = ? AND status = ?",
        )
        .run(now, attemptKey, id, attempt.status);
      if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
        this.db.exec("ROLLBACK");
        return {
          locked: false,
          cancelled: false,
          work: existing,
          error: `Work ${id} attempt ${attemptKey} changed before cancellation lock.`,
        };
      }
      this.db.exec("COMMIT");
      const updated = this.getWork(id);
      if (!updated) {
        return { locked: true, cancelled: false, work: null };
      }
      this.emitWorkChange(updated);
      return { locked: true, cancelled: false, work: updated };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  finalizeWorkCancelled(
    workId: string,
    attemptId: string,
  ): { ok: boolean; work: DelegatedWorkRecord | null; error?: string } {
    const existing = this.getWork(workId);
    if (!existing) {
      return { ok: false, work: null, error: `Work ${workId} not found.` };
    }
    if (existing.status === "cancelled" && existing.attemptId === attemptId) {
      return { ok: true, work: existing };
    }
    if (existing.status !== "cancelling" || existing.attemptId !== attemptId) {
      return {
        ok: false,
        work: existing,
        error: `Work ${workId} attempt ${attemptId} is not cancelling.`,
      };
    }
    const settled = this.settleWork(workId, "cancelled", undefined, attemptId);
    if (settled.settled) {
      return { ok: true, work: settled.work };
    }
    const latest = this.getWork(workId);
    if (latest?.status === "cancelled" && latest.attemptId === attemptId) {
      return { ok: true, work: latest };
    }
    return {
      ok: false,
      work: settled.work ?? latest,
      error: `Work ${workId} attempt ${attemptId} could not be finalized.`,
    };
  }

  settleWork(
    workId: string,
    status: "completed" | "cancelled" | "failed",
    resultText: string | undefined,
    attemptId: string,
  ): {
    settled: boolean;
    work: DelegatedWorkRecord | null;
    batchCompleted: boolean;
    batchWorks: DelegatedWorkRecord[];
  } {
    if (!attemptId) {
      return {
        settled: false,
        work: this.getWork(workId),
        batchCompleted: false,
        batchWorks: [],
      };
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getWork(workId);
      const wantedStatus =
        status === "cancelled"
          ? existing?.status === "cancelling"
          : existing?.status === "open";
      if (!existing || !wantedStatus || existing.attemptId !== attemptId) {
        this.db.exec("COMMIT");
        return {
          settled: false,
          work: existing,
          batchCompleted: false,
          batchWorks: [],
        };
      }
      const attempt = this.getAttempt(workId, attemptId);
      const wantedAttempt =
        status === "cancelled"
          ? attempt?.status === "cancelling"
          : attempt?.status === "running";
      if (!attempt || !wantedAttempt) {
        this.db.exec("COMMIT");
        return {
          settled: false,
          work: existing,
          batchCompleted: false,
          batchWorks: [],
        };
      }
      const now = Date.now();
      const finalText = resultText ?? existing.resultText;
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = ?, result_text = ?, updated_at = ?, settled_at = ? WHERE id = ? AND status = ?",
        )
        .run(status, finalText ?? null, now, now, workId, existing.status);
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = ?, updated_at = ? WHERE id = ? AND work_id = ? AND status = ?",
        )
        .run(status, now, attemptId, workId, attempt.status);
      if (existing.remoteRole === "origin") {
        const settledWork = this.getWork(workId);
        if (settledWork) {
          if (status === "cancelled") {
            const cancelEvent = deriveRemoteCancelEvent(settledWork);
            if (cancelEvent) {
              recordRemoteEventConfirm(
                this.db,
                workEventKey(cancelEvent),
                cancelEvent.workId,
                cancelEvent.attemptId,
                cancelEvent.kind,
              );
            }
          } else {
            const submitEvent = deriveRemoteSubmitEvent(settledWork);
            if (submitEvent) {
              recordRemoteEventConfirm(
                this.db,
                workEventKey(submitEvent),
                submitEvent.workId,
                submitEvent.attemptId,
                submitEvent.kind,
              );
            }
          }
        }
      }
      if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
        this.db.exec("ROLLBACK");
        return {
          settled: false,
          work: existing,
          batchCompleted: false,
          batchWorks: [],
        };
      }
      this.db.exec("COMMIT");
      const updated = this.getWork(workId);
      this.emitWorkChange(updated);
      return {
        settled: true,
        work: updated,
        batchCompleted: true,
        batchWorks: updated ? [updated] : [],
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  pendingRemoteEvents(): WorkEvent[] {
    const events: WorkEvent[] = [];
    for (const workId of listRemotePendingWorkIds(this.db)) {
      const work = this.getWork(workId);
      if (!work) continue;
      const event = deriveRemoteEvent(work);
      if (!event) continue;
      if (isRemoteEventConfirmed(this.db, workEventKey(event))) continue;
      events.push(event);
    }
    return events;
  }

  confirmRemoteEvent(e: WorkEvent): void {
    const work = this.getWork(e.workId);
    if (!work) return;
    const current = deriveRemoteEvent(work);
    if (!current) return;
    const key = workEventKey(current);
    if (workEventKey(e) !== key) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      recordRemoteEventConfirm(
        this.db,
        key,
        current.workId,
        current.attemptId,
        current.kind,
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.emitWorkChange({ ...work, remoteReceived: true });
  }

  importRemoteAttempt(e: WorkEvent): DelegatedWorkRecord | null {
    const event = parseWorkEvent(e);
    if (event.kind !== "submit" && event.kind !== "cancel") {
      throw new Error("Remote work import accepts only submit and cancel events.");
    }
    const workId = event.workId;
    const attemptId = event.attemptId;
    const callerHost = event.callerHost;
    const calleeHost = event.calleeHost;
    const callerBotId = event.callerBotId;
    const calleeBotId = event.calleeBotId;
    const callerUuid = event.callerUuid;
    const calleeUuid = event.calleeUuid;
    const attemptSeq = event.attemptSeq;
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    const finish = (value: DelegatedWorkRecord | null, notify: boolean): DelegatedWorkRecord | null => {
      this.db.exec("COMMIT");
      if (notify && value) this.emitWorkChange(value);
      return value;
    };
    try {
      const existing = this.getWork(workId);
      if (!existing) {
        if (event.kind === "submit") {
          if (attemptSeq !== 1) {
            throw new Error("First remote submit must use attempt sequence 1.");
          }
          const goal = event.goal ?? "";
          this.db
            .prepare(
              "INSERT INTO works (id, batch_id, caller_bot_id, callee_bot_id, caller_lifeline_key, goal, deliver_to, status, ask_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'me', 'open', 0, ?, ?)",
            )
            .run(workId, workId, callerBotId, calleeBotId, "work:" + workId, goal, now, now);
          this.db
            .prepare(
              "INSERT INTO work_targets (work_id, caller_uuid, callee_uuid, reply_platform, reply_account_id, reply_channel_id, updated_at) VALUES (?, ?, ?, NULL, NULL, NULL, ?)",
            )
            .run(workId, callerUuid, calleeUuid, now);
          this.createAttempt(workId, 1, "running");
        } else {
          const goal = event.goal ?? "";
          const reason = typeof event.text === "string" ? event.text : null;
          this.db
            .prepare(
              "INSERT INTO works (id, batch_id, caller_bot_id, callee_bot_id, caller_lifeline_key, goal, deliver_to, status, ask_count, result_text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'me', 'cancelling', 0, ?, ?, ?)",
            )
            .run(workId, workId, callerBotId, calleeBotId, "work:" + workId, goal, reason, now, now);
          this.db
            .prepare(
              "INSERT INTO work_targets (work_id, caller_uuid, callee_uuid, reply_platform, reply_account_id, reply_channel_id, updated_at) VALUES (?, ?, ?, NULL, NULL, NULL, ?)",
            )
            .run(workId, callerUuid, calleeUuid, now);
          this.createAttempt(workId, attemptSeq, "cancelling");
        }
        writeRemoteWorkMeta(this.db, {
          workId,
          callerHost,
          calleeHost,
          remoteRole: "executor",
        });
        const created = this.getWork(workId);
        return finish(created, created !== null);
      }
      const meta = readRemoteWorkMeta(this.db, workId);
      if (
        !meta ||
        meta.remoteRole !== "executor" ||
        meta.callerHost !== callerHost ||
        meta.calleeHost !== calleeHost ||
        existing.callerLifelineKey !== "work:" + workId ||
        existing.callerBotId !== callerBotId ||
        existing.calleeBotId !== calleeBotId ||
        !sameUuidValue(existing.callerUuid, callerUuid) ||
        !sameUuidValue(existing.calleeUuid, calleeUuid)
      ) {
        throw new Error("Remote work event conflicts with projection " + workId + ".");
      }
      const latest = this.getLatestAttempt(workId);
      if (!latest) {
        throw new Error("Remote work projection " + workId + " has no attempt.");
      }
      if (attemptSeq < latest.seq) {
        return finish(null, false);
      }
      if (attemptSeq === latest.seq) {
        if (event.kind === "submit") {
          if (existing.status === "cancelling" || existing.status === "cancelled") {
            return finish(null, false);
          }
          if (existing.goal !== event.goal) {
            throw new Error("Remote work event conflicts with goal for " + workId + ".");
          }
          return finish(existing, false);
        }
        if (existing.status === "cancelled") {
          return finish(existing.attemptId === attemptId ? existing : null, false);
        }
        if (existing.status === "cancelling") {
          return finish(existing.attemptId === attemptId ? existing : null, false);
        }
        if (existing.status === "completed" || existing.status === "failed") {
          return finish(null, false);
        }
        if (existing.status !== "open" && existing.status !== "waiting_ask") {
          return finish(null, false);
        }
        if (latest.status !== "running" && latest.status !== "waiting_ask") {
          throw new Error("Remote cancellation conflicts with attempt " + latest.id + ".");
        }
        const reason = typeof event.text === "string" ? event.text : null;
        const workUpdate = this.db
          .prepare(
            "UPDATE works SET status = 'cancelling', result_text = CASE WHEN ? IS NOT NULL THEN ? ELSE result_text END, updated_at = ? WHERE id = ? AND status = ?",
          )
          .run(reason, reason, now, workId, existing.status);
        const attemptUpdate = this.db
          .prepare(
            "UPDATE work_attempts SET status = 'cancelling', updated_at = ? WHERE id = ? AND work_id = ? AND status = ?",
          )
          .run(now, attemptId, workId, latest.status);
        if (Number(workUpdate.changes ?? 0) !== 1 || Number(attemptUpdate.changes ?? 0) !== 1) {
          throw new Error("Remote cancellation changed before applying to " + workId + ".");
        }
        const updated = this.getWork(workId);
        return finish(updated, updated !== null);
      }
      if (event.kind === "cancel") {
        if (
          existing.status !== "waiting_ask" ||
          latest.status !== "waiting_ask" ||
          attemptSeq !== latest.seq + 1
        ) {
          return finish(null, false);
        }
        const reason = typeof event.text === "string" ? event.text : null;
        const workUpdate = this.db
          .prepare(
            "UPDATE works SET status = 'cancelling', result_text = CASE WHEN ? IS NOT NULL THEN ? ELSE result_text END, updated_at = ? WHERE id = ? AND status = 'waiting_ask'",
          )
          .run(reason, reason, now, workId);
        if (Number(workUpdate.changes ?? 0) !== 1) {
          throw new Error("Remote cancellation changed before applying to " + workId + ".");
        }
        this.createAttempt(workId, attemptSeq, "cancelling");
        const updated = this.getWork(workId);
        return finish(updated, updated !== null);
      }
      if (existing.status === "cancelling" || existing.status === "cancelled") {
        return finish(null, false);
      }
      if (existing.goal !== event.goal) {
        throw new Error("Remote work event conflicts with goal for " + workId + ".");
      }
      if (attemptSeq !== latest.seq + 1) {
        throw new Error("Remote follow-up submit must advance the attempt sequence by one.");
      }
      if (existing.status !== "waiting_ask" || latest.status !== "waiting_ask") {
        throw new Error("Remote follow-up submit requires a waiting attempt.");
      }
      const answer = typeof event.text === "string" ? event.text : "";
      const attemptUpdate = this.db
        .prepare(
          "UPDATE work_attempts SET status = 'answered', answer = ?, updated_at = ? WHERE id = ? AND work_id = ? AND status = 'waiting_ask'",
        )
        .run(answer, now, latest.id, workId);
      const workUpdate = this.db
        .prepare(
          "UPDATE works SET status = 'open', answer = ?, updated_at = ? WHERE id = ? AND status = 'waiting_ask'",
        )
        .run(answer, now, workId);
      if (Number(attemptUpdate.changes ?? 0) !== 1 || Number(workUpdate.changes ?? 0) !== 1) {
        throw new Error("Remote follow-up submit changed before applying to " + workId + ".");
      }
      this.createAttempt(workId, attemptSeq, "running");
      const updated = this.getWork(workId);
      return finish(updated, updated !== null);
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  claimRemoteExecution(workId: string, attemptId: string): boolean {
    const id = workId.trim();
    const attemptKey = attemptId.trim();
    if (!id || !attemptKey) return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(id);
      if (
        !work ||
        work.remoteRole !== "executor" ||
        work.status !== "open" ||
        work.attemptId !== attemptKey
      ) {
        this.db.exec("COMMIT");
        return false;
      }
      const attempt = this.getAttempt(id, attemptKey);
      if (!attempt || attempt.status !== "running") {
        this.db.exec("COMMIT");
        return false;
      }
      const claimed = insertRemoteAttemptClaim(this.db, id, attemptKey);
      this.db.exec("COMMIT");
      return claimed;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recoverRemoteExecutions(): DelegatedWorkRecord[] {
    const recoverable: DelegatedWorkRecord[] = [];
    for (const workId of listRecoverableRemoteWorkIds(this.db)) {
      const work = this.getWork(workId);
      if (!work || work.remoteRole !== "executor") continue;
      if (work.status === "cancelling") {
        recoverable.push(work);
        continue;
      }
      if (work.status !== "open" || !work.attemptId) continue;
      if (!remoteAttemptClaimed(this.db, workId, work.attemptId)) {
        recoverable.push(work);
        continue;
      }
      this.settleWork(
        workId,
        "failed",
        "Result unknown: remote execution was interrupted.",
        work.attemptId,
      );
    }
    return recoverable;
  }

  claimRemoteNotice(
    workId: string,
    attemptId: string,
    phase: "question" | "result",
  ): boolean {
    const id = workId.trim();
    const attemptKey = attemptId.trim();
    if (!id || !attemptKey) return false;
    if (phase !== "question" && phase !== "result") return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(id);
      if (
        !work ||
        work.remoteRole !== "origin" ||
        work.attemptId !== attemptKey ||
        work.callerLifelineKey.startsWith("cli-work:")
      ) {
        this.db.exec("COMMIT");
        return false;
      }
      const attempt = this.getAttempt(id, attemptKey);
      const statusMatches =
        phase === "question"
          ? work.status === "waiting_ask" && attempt?.status === "waiting_ask"
          : (work.status === "completed" ||
              work.status === "failed" ||
              work.status === "cancelled") &&
            attempt?.status === work.status;
      if (!statusMatches) {
        this.db.exec("COMMIT");
        return false;
      }
      const claimed = insertRemoteNoticeClaim(this.db, id, attemptKey, phase);
      this.db.exec("COMMIT");
      return claimed;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  finishRemoteNotice(
    workId: string,
    attemptId: string,
    phase: "question" | "result",
  ): void {
    const id = workId.trim();
    const attemptKey = attemptId.trim();
    if (!id || !attemptKey) return;
    if (phase !== "question" && phase !== "result") return;
    markRemoteNoticeNotified(this.db, id, attemptKey, phase);
  }

  // ---- Zero-wake silent Bot notes (note_bot) ----

  addNote(targetBotId: string, fromBotId: string, note: string): BotNoteRecord {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO bot_notes(id, target_bot_id, from_bot_id, note, consumed, created_at) VALUES(?, ?, ?, ?, 0, ?)",
      )
      .run(id, targetBotId, fromBotId, note, now);
    return { id, targetBotId, fromBotId, note, createdAtMs: now };
  }

  consumeNotes(targetBotId: string): BotNoteRecord[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM bot_notes WHERE target_bot_id = ? AND consumed = 0 ORDER BY created_at ASC",
        )
        .all(targetBotId) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        this.db
          .prepare(
            "UPDATE bot_notes SET consumed = 1 WHERE target_bot_id = ? AND consumed = 0",
          )
          .run(targetBotId);
      }
      this.db.exec("COMMIT");
      return rows.map((r) => ({
        id: String(r.id),
        targetBotId: String(r.target_bot_id),
        fromBotId: String(r.from_bot_id),
        note: String(r.note),
        createdAtMs: Number(r.created_at),
      }));
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  countUnreadNotes(targetBotId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM bot_notes WHERE target_bot_id = ? AND consumed = 0",
      )
      .get(targetBotId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  upsertPersistedBot(id: string, config: unknown): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_bots (id, config_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(id, JSON.stringify(config), now);
  }

  listPersistedBots<T = Record<string, unknown>>(): T[] {
    const rows = this.db
      .prepare("SELECT config_json FROM team_bots ORDER BY updated_at ASC")
      .all() as Array<{ config_json?: string }>;
    const out: T[] = [];
    for (const r of rows) {
      if (!r.config_json) continue;
      try {
        out.push(JSON.parse(r.config_json) as T);
      } catch {
        // ignore corrupt row
      }
    }
    return out;
  }

  deletePersistedBot(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM team_bots WHERE id = ?")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  upsertTeamGroup(group: {
    id: string;
    platform: string;
    channelId: string;
    name: string;
    memberCount?: number | null;
    defaultBotId?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_groups (id, platform, channel_id, name, member_count, default_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = CASE WHEN excluded.name != '' THEN excluded.name ELSE team_groups.name END,
           member_count = COALESCE(excluded.member_count, team_groups.member_count),
           default_bot_id = COALESCE(excluded.default_bot_id, team_groups.default_bot_id),
           updated_at = excluded.updated_at`,
      )
      .run(
        group.id,
        group.platform,
        group.channelId,
        group.name,
        group.memberCount ?? null,
        group.defaultBotId ?? null,
        now,
      );
  }

  getTeamGroup(id: string): TeamGroupRecord | undefined {
    const r = this.db
      .prepare(
        "SELECT id, platform, channel_id, name, member_count, default_bot_id, updated_at FROM team_groups WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          platform: string;
          channel_id: string;
          name: string;
          member_count: number | null;
          default_bot_id: string | null;
          updated_at: number;
        }
      | undefined;
    if (!r) return undefined;
    return {
      id: r.id,
      platform: r.platform,
      channelId: r.channel_id,
      name: r.name,
      memberCount: typeof r.member_count === "number" ? r.member_count : null,
      defaultBotId: r.default_bot_id ?? null,
      updatedAtMs: r.updated_at,
    };
  }

  listTeamGroups(): TeamGroupRecord[] {
    const rows = this.db
      .prepare(
        "SELECT id, platform, channel_id, name, member_count, default_bot_id, updated_at FROM team_groups ORDER BY platform ASC, channel_id ASC",
      )
      .all() as Array<{
      id: string;
      platform: string;
      channel_id: string;
      name: string;
      member_count: number | null;
      default_bot_id: string | null;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      channelId: r.channel_id,
      name: r.name,
      memberCount: typeof r.member_count === "number" ? r.member_count : null,
      defaultBotId: r.default_bot_id ?? null,
      updatedAtMs: r.updated_at,
    }));
  }
}
