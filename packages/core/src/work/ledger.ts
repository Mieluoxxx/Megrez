import type { DatabaseSync } from "node:sqlite";
import type { DelegatedWorkRecord } from "../coordination.js";
import type { WorkEvent } from "./protocol.js";
import { workEventKey } from "./protocol.js";

export type RemoteWorkRole = "origin" | "executor";

export interface RemoteWorkMeta {
  workId: string;
  callerHost?: string;
  calleeHost?: string;
  remoteRole?: RemoteWorkRole;
}

export function ensureRemoteLedgerSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_remote_meta (
      work_id TEXT PRIMARY KEY,
      caller_host TEXT,
      callee_host TEXT,
      remote_role TEXT
    );

    CREATE TABLE IF NOT EXISTS remote_attempt_claims (
      work_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (work_id, attempt_id)
    );

    CREATE TABLE IF NOT EXISTS remote_event_acks (
      event_key TEXT PRIMARY KEY,
      acked_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remote_notice_claims (
      work_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (work_id, attempt_id, phase)
    );

    CREATE TABLE IF NOT EXISTS remote_event_targets (
      event_key TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      kind TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_remote_event_targets_ref
      ON remote_event_targets(work_id, attempt_id, kind);
    CREATE INDEX IF NOT EXISTS idx_work_remote_meta_role
      ON work_remote_meta(remote_role, work_id);
    CREATE INDEX IF NOT EXISTS idx_works_status_created
      ON works(status, created_at);
  `);
}

export function readRemoteWorkMeta(
  db: DatabaseSync,
  workId: string,
): RemoteWorkMeta | undefined {
  const row = db
    .prepare(
      "SELECT work_id, caller_host, callee_host, remote_role FROM work_remote_meta WHERE work_id = ?",
    )
    .get(workId) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  const meta: RemoteWorkMeta = { workId: String(row.work_id) };
  if (typeof row.caller_host === "string" && row.caller_host) {
    meta.callerHost = row.caller_host;
  }
  if (typeof row.callee_host === "string" && row.callee_host) {
    meta.calleeHost = row.callee_host;
  }
  if (row.remote_role === "origin") {
    meta.remoteRole = "origin";
  } else if (row.remote_role === "executor") {
    meta.remoteRole = "executor";
  }
  return meta;
}

export function writeRemoteWorkMeta(db: DatabaseSync, meta: RemoteWorkMeta): void {
  db.prepare(
    `INSERT INTO work_remote_meta(work_id, caller_host, callee_host, remote_role)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(work_id) DO UPDATE SET
       caller_host = excluded.caller_host,
       callee_host = excluded.callee_host,
       remote_role = excluded.remote_role`,
  ).run(
    meta.workId,
    meta.callerHost ?? null,
    meta.calleeHost ?? null,
    meta.remoteRole ?? null,
  );
}

export function listRemotePendingWorkIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT w.id AS id
       FROM works w
       JOIN work_remote_meta m ON m.work_id = w.id
       JOIN work_attempts wa ON wa.work_id = w.id
         AND wa.seq = (SELECT MAX(wa2.seq) FROM work_attempts wa2 WHERE wa2.work_id = w.id)
       WHERE (
         (m.remote_role = 'origin' AND w.status IN ('open', 'cancelling'))
         OR (m.remote_role = 'executor' AND w.status IN ('waiting_ask', 'completed', 'failed', 'cancelled'))
       )
       AND NOT EXISTS (
         SELECT 1
         FROM remote_event_targets t
         JOIN remote_event_acks a ON a.event_key = t.event_key
         WHERE t.work_id = w.id
           AND t.attempt_id = wa.id
           AND t.kind = CASE
             WHEN m.remote_role = 'origin' AND w.status = 'open' THEN 'submit'
             WHEN m.remote_role = 'origin' AND w.status = 'cancelling' THEN 'cancel'
             WHEN m.remote_role = 'executor' AND w.status = 'waiting_ask' THEN 'ask'
             WHEN m.remote_role = 'executor' AND w.status IN ('completed', 'failed') THEN 'result'
             WHEN m.remote_role = 'executor' AND w.status = 'cancelled' THEN 'cancelled'
             ELSE NULL
           END
       )
       ORDER BY w.created_at ASC, w.rowid ASC`,
    )
    .all() as Array<{ id?: unknown }>;
  const ids: string[] = [];
  for (const row of rows) {
    if (typeof row.id === "string") ids.push(row.id);
  }
  return ids;
}

export function listRecoverableRemoteWorkIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT w.id AS id
       FROM works w
       JOIN work_remote_meta m ON m.work_id = w.id
       WHERE m.remote_role = 'executor'
         AND w.status IN ('open', 'cancelling')
       ORDER BY w.created_at ASC, w.rowid ASC`,
    )
    .all() as Array<{ id?: unknown }>;
  const ids: string[] = [];
  for (const row of rows) {
    if (typeof row.id === "string") ids.push(row.id);
  }
  return ids;
}

export function isRemoteEventConfirmed(db: DatabaseSync, eventKey: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM remote_event_acks WHERE event_key = ?")
    .get(eventKey) as { present?: number } | undefined;
  return row !== undefined;
}

export function recordRemoteEventConfirm(
  db: DatabaseSync,
  eventKey: string,
  workId: string,
  attemptId: string,
  kind: WorkEvent["kind"],
): void {
  const now = Date.now();
  db.prepare(
    "INSERT OR IGNORE INTO remote_event_acks(event_key, acked_at) VALUES (?, ?)",
  ).run(eventKey, now);
  db.prepare(
    "INSERT OR IGNORE INTO remote_event_targets(event_key, work_id, attempt_id, kind) VALUES (?, ?, ?, ?)",
  ).run(eventKey, workId, attemptId, kind);
}

export function remoteAttemptClaimed(
  db: DatabaseSync,
  workId: string,
  attemptId: string,
): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM remote_attempt_claims WHERE work_id = ? AND attempt_id = ?")
    .get(workId, attemptId) as { present?: number } | undefined;
  return row !== undefined;
}

export function insertRemoteAttemptClaim(
  db: DatabaseSync,
  workId: string,
  attemptId: string,
): boolean {
  const result = db
    .prepare(
      "INSERT OR IGNORE INTO remote_attempt_claims(work_id, attempt_id, claimed_at) VALUES (?, ?, ?)",
    )
    .run(workId, attemptId, Date.now());
  return Number(result.changes ?? 0) > 0;
}

type RemoteEventBase = {
  workId: string;
  attemptId: string;
  attemptSeq: number;
  callerHost: string;
  calleeHost: string;
  callerBotId: string;
  calleeBotId: string;
  callerUuid: string;
  calleeUuid: string;
};

function remoteEventBase(work: DelegatedWorkRecord): RemoteEventBase | null {
  if (!work.remoteRole) return null;
  if (!work.attemptId || typeof work.attemptSeq !== "number") return null;
  const callerHost = work.callerHost;
  const calleeHost = work.calleeHost;
  const callerUuid = work.callerUuid;
  const calleeUuid = work.calleeUuid;
  if (!callerHost || !calleeHost || !callerUuid || !calleeUuid) return null;
  return {
    workId: work.id,
    attemptId: work.attemptId,
    attemptSeq: work.attemptSeq,
    callerHost,
    calleeHost,
    callerBotId: work.callerBotId,
    calleeBotId: work.calleeBotId,
    callerUuid,
    calleeUuid,
  };
}

function stableEventText(value: string | null | undefined, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function deriveRemoteSubmitEvent(work: DelegatedWorkRecord): WorkEvent | null {
  const base = remoteEventBase(work);
  if (!base) return null;
  if (base.attemptSeq > 1) {
    if (typeof work.answer !== "string" || !work.answer.trim()) return null;
    return {
      ...base,
      kind: "submit",
      goal: work.goal,
      text: work.answer,
    };
  }
  return {
    ...base,
    kind: "submit",
    goal: work.goal,
  };
}

export function deriveRemoteCancelEvent(work: DelegatedWorkRecord): WorkEvent | null {
  const base = remoteEventBase(work);
  if (!base) return null;
  return {
    ...base,
    kind: "cancel",
    text: stableEventText(work.resultText, "Cancelled by caller."),
  };
}

export function deriveRemoteEvent(work: DelegatedWorkRecord): WorkEvent | null {
  if (!work.remoteRole) return null;
  const base = remoteEventBase(work);
  if (!base) return null;
  if (work.remoteRole === "origin") {
    if (work.status === "open") return deriveRemoteSubmitEvent(work);
    if (work.status === "cancelling") return deriveRemoteCancelEvent(work);
    return null;
  }
  if (work.status === "waiting_ask") {
    if (typeof work.question !== "string" || !work.question.trim()) return null;
    return { ...base, kind: "ask", text: work.question };
  }
  if (work.status === "completed") {
    return {
      ...base,
      kind: "result",
      outcome: "completed",
      text: stableEventText(work.resultText, "Completed."),
    };
  }
  if (work.status === "failed") {
    return {
      ...base,
      kind: "result",
      outcome: "failed",
      text: stableEventText(work.resultText, "Failed."),
    };
  }
  if (work.status === "cancelled") {
    return {
      ...base,
      kind: "cancelled",
      ...(work.resultText !== null
        ? { text: stableEventText(work.resultText, "Cancelled.") }
        : {}),
    };
  }
  return null;
}

export function isRemoteWorkReceived(db: DatabaseSync, work: DelegatedWorkRecord): boolean {
  if (!work.remoteRole) return false;
  const active = deriveRemoteEvent(work);
  if (active) return isRemoteEventConfirmed(db, workEventKey(active));
  if (work.remoteRole !== "origin") return false;
  if (work.status === "waiting_ask" || work.status === "completed" || work.status === "failed") {
    const submit = deriveRemoteSubmitEvent(work);
    return submit ? isRemoteEventConfirmed(db, workEventKey(submit)) : false;
  }
  if (work.status === "cancelled") {
    const cancel = deriveRemoteCancelEvent(work);
    return cancel ? isRemoteEventConfirmed(db, workEventKey(cancel)) : false;
  }
  return false;
}

export type RemoteNoticePhase = "question" | "result";

export function insertRemoteNoticeClaim(
  db: DatabaseSync,
  workId: string,
  attemptId: string,
  phase: RemoteNoticePhase,
): boolean {
  const result = db
    .prepare(
      "INSERT OR IGNORE INTO remote_notice_claims(work_id, attempt_id, phase, state, updated_at) VALUES (?, ?, ?, 'unknown', ?)",
    )
    .run(workId, attemptId, phase, Date.now());
  return Number(result.changes ?? 0) > 0;
}

export function markRemoteNoticeNotified(
  db: DatabaseSync,
  workId: string,
  attemptId: string,
  phase: RemoteNoticePhase,
): void {
  db.prepare(
    "UPDATE remote_notice_claims SET state = 'notified', updated_at = ? WHERE work_id = ? AND attempt_id = ? AND phase = ?",
  ).run(Date.now(), workId, attemptId, phase);
}
