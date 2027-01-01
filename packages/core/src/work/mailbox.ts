import type { DatabaseSync } from "node:sqlite";
import { parseWorkEvent, workEventKey, type WorkEvent } from "./protocol.js";

export type WorkMailboxSendResult =
  | { ok: true; received: boolean }
  | { ok: false; conflict: true };

function normalizeIdentity(value: string): string {
  return value.trim().toLowerCase();
}

export class WorkMailbox {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec([
      "CREATE TABLE IF NOT EXISTS cp_work_events (",
      "  key TEXT PRIMARY KEY,",
      "  work_id TEXT NOT NULL,",
      "  attempt_id TEXT NOT NULL,",
      "  attempt_seq INTEGER NOT NULL,",
      "  kind TEXT NOT NULL,",
      "  caller_host TEXT NOT NULL,",
      "  callee_host TEXT NOT NULL,",
      "  caller_bot_id TEXT NOT NULL,",
      "  callee_bot_id TEXT NOT NULL,",
      "  caller_uuid TEXT NOT NULL,",
      "  callee_uuid TEXT NOT NULL,",
      "  sender_host TEXT NOT NULL,",
      "  target_host TEXT NOT NULL,",
      "  event_json TEXT NOT NULL,",
      "  created_at INTEGER NOT NULL,",
      "  acked_at INTEGER",
      ");",
      "CREATE INDEX IF NOT EXISTS idx_cp_work_events_target ON cp_work_events(target_host, acked_at, created_at);",
      "CREATE INDEX IF NOT EXISTS idx_cp_work_events_dispatch ON cp_work_events(work_id, attempt_id, kind);",
      "CREATE TABLE IF NOT EXISTS cp_work_revoked_hosts (",
      "  host_id TEXT PRIMARY KEY,",
      "  revoked_at INTEGER NOT NULL",
      ");",
      "CREATE TABLE IF NOT EXISTS cp_work_room_replies (",
      "  host_id TEXT NOT NULL,",
      "  caller_uuid TEXT NOT NULL,",
      "  work_id TEXT NOT NULL,",
      "  attempt_id TEXT NOT NULL,",
      "  phase TEXT NOT NULL,",
      "  room_id TEXT NOT NULL,",
      "  text TEXT NOT NULL,",
      "  seq INTEGER NOT NULL,",
      "  created_at INTEGER NOT NULL,",
      "  PRIMARY KEY (host_id, caller_uuid, work_id, attempt_id, phase)",
      ");",
    ].join("\n"));
  }

  isHostRevoked(hostId: string): boolean {
    const clean = hostId.trim().toLowerCase();
    if (!clean) return true;
    const row = this.db
      .prepare("SELECT host_id FROM cp_work_revoked_hosts WHERE host_id = ?")
      .get(clean) as { host_id?: string } | undefined;
    return Boolean(row?.host_id);
  }

  revokeHost(hostId: string): void {
    const clean = hostId.trim().toLowerCase();
    if (!clean) return;
    const apply = () => {
      this.db
        .prepare("INSERT OR REPLACE INTO cp_work_revoked_hosts (host_id, revoked_at) VALUES (?, ?)")
        .run(clean, Date.now());
      this.db
        .prepare("DELETE FROM cp_work_events WHERE sender_host = ? OR target_host = ?")
        .run(clean, clean);
    };
    if (this.db.isTransaction) {
      apply();
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      apply();
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  send(event: WorkEvent, senderHost: string, targetHost: string): WorkMailboxSendResult {
    const key = workEventKey(event);
    const eventJson = JSON.stringify(event);
    const callerHost = normalizeIdentity(event.callerHost);
    const calleeHost = normalizeIdentity(event.calleeHost);
    const callerBotId = normalizeIdentity(event.callerBotId);
    const calleeBotId = normalizeIdentity(event.calleeBotId);
    const callerUuid = normalizeIdentity(event.callerUuid);
    const calleeUuid = normalizeIdentity(event.calleeUuid);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT event_json, acked_at FROM cp_work_events WHERE key = ?")
        .get(key) as { event_json?: string; acked_at?: number | null } | undefined;
      if (existing) {
        let same = existing.event_json === eventJson;
        if (!same && typeof existing.event_json === "string") {
          try {
            same = JSON.stringify(parseWorkEvent(JSON.parse(existing.event_json))) === eventJson;
          } catch {
            same = false;
          }
        }
        if (!same) {
          this.db.exec("ROLLBACK");
          return { ok: false, conflict: true };
        }
        this.db.exec("COMMIT");
        return { ok: true, received: existing.acked_at != null };
      }
      const participantConflict = this.db
        .prepare(
          "SELECT 1 AS ok FROM cp_work_events WHERE work_id = ? AND (caller_host != ? OR callee_host != ? OR caller_bot_id != ? OR callee_bot_id != ? OR caller_uuid != ? OR callee_uuid != ?) LIMIT 1",
        )
        .get(
          event.workId,
          callerHost,
          calleeHost,
          callerBotId,
          calleeBotId,
          callerUuid,
          calleeUuid,
        ) as { ok?: number } | undefined;
      if (participantConflict?.ok === 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, conflict: true };
      }
      this.db
        .prepare(
          "INSERT INTO cp_work_events (key, work_id, attempt_id, attempt_seq, kind, caller_host, callee_host, caller_bot_id, callee_bot_id, caller_uuid, callee_uuid, sender_host, target_host, event_json, created_at, acked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        )
        .run(
          key,
          event.workId,
          event.attemptId,
          event.attemptSeq,
          event.kind,
          callerHost,
          calleeHost,
          callerBotId,
          calleeBotId,
          callerUuid,
          calleeUuid,
          normalizeIdentity(senderHost),
          normalizeIdentity(targetHost),
          eventJson,
          Date.now(),
        );
      this.db.exec("COMMIT");
      return { ok: true, received: false };
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  pull(targetHost: string): WorkEvent[] {
    const host = normalizeIdentity(targetHost);
    const rows = this.db
      .prepare(
        "SELECT key, event_json FROM cp_work_events WHERE target_host = ? AND acked_at IS NULL ORDER BY CASE WHEN kind = 'cancel' THEN 0 ELSE 1 END, created_at ASC, rowid ASC",
      )
      .all(host) as Array<{ key?: string; event_json?: string }>;
    const events: WorkEvent[] = [];
    for (const row of rows) {
      try {
        const raw: unknown = JSON.parse(String(row.event_json ?? ""));
        const event = parseWorkEvent(raw);
        if (row.key !== workEventKey(event)) continue;
        const originToExecutor = event.kind === "submit" || event.kind === "cancel";
        const expectedTarget = normalizeIdentity(originToExecutor ? event.calleeHost : event.callerHost);
        if (expectedTarget !== host) continue;
        events.push(event);
      } catch {
        continue;
      }
    }
    return events;
  }

  ack(targetHost: string, key: string): boolean {
    const host = normalizeIdentity(targetHost);
    const cleanKey = key.trim();
    if (!host || !cleanKey) return false;
    const row = this.db
      .prepare("SELECT 1 AS ok FROM cp_work_events WHERE key = ? AND target_host = ?")
      .get(cleanKey, host) as { ok?: number } | undefined;
    if (row?.ok !== 1) return false;
    this.db
      .prepare("UPDATE cp_work_events SET acked_at = ? WHERE key = ? AND target_host = ? AND acked_at IS NULL")
      .run(Date.now(), cleanKey, host);
    return true;
  }

  hasDispatchFor(event: WorkEvent): boolean {
    if (event.kind !== "ask" && event.kind !== "result" && event.kind !== "cancelled") return false;
    const requiredKind = event.kind === "cancelled" ? "cancel" : "submit";
    const row = this.db
      .prepare(
        "SELECT 1 AS ok FROM cp_work_events WHERE work_id = ? AND attempt_id = ? AND kind = ? AND caller_host = ? AND callee_host = ? AND caller_bot_id = ? AND callee_bot_id = ? AND caller_uuid = ? AND callee_uuid = ? LIMIT 1",
      )
      .get(
        event.workId,
        event.attemptId,
        requiredKind,
        normalizeIdentity(event.callerHost),
        normalizeIdentity(event.calleeHost),
        normalizeIdentity(event.callerBotId),
        normalizeIdentity(event.calleeBotId),
        normalizeIdentity(event.callerUuid),
        normalizeIdentity(event.calleeUuid),
      ) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  getRoomReplyReceipt(input: {
    hostId: string;
    callerUuid: string;
    workId: string;
    attemptId: string;
    phase: string;
  }): { roomId: string; text: string; seq: number } | null {
    const row = this.db
      .prepare(
        "SELECT room_id, text, seq FROM cp_work_room_replies WHERE host_id = ? AND caller_uuid = ? AND work_id = ? AND attempt_id = ? AND phase = ?",
      )
      .get(
        normalizeIdentity(input.hostId),
        input.callerUuid.trim(),
        input.workId,
        input.attemptId,
        input.phase,
      ) as { room_id?: string; text?: string; seq?: number } | undefined;
    if (!row) return null;
    return { roomId: String(row.room_id), text: String(row.text), seq: Number(row.seq) };
  }

  storeRoomReplyReceipt(input: {
    hostId: string;
    callerUuid: string;
    workId: string;
    attemptId: string;
    phase: string;
    roomId: string;
    text: string;
    seq: number;
  }): void {
    this.db
      .prepare(
        "INSERT INTO cp_work_room_replies (host_id, caller_uuid, work_id, attempt_id, phase, room_id, text, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        normalizeIdentity(input.hostId),
        input.callerUuid.trim(),
        input.workId,
        input.attemptId,
        input.phase,
        input.roomId,
        input.text,
        input.seq,
        Date.now(),
      );
  }

  hasRoomReplyEvidence(input: {
    workId: string;
    attemptId: string;
    phase: "question" | "result";
    callerHost: string;
    callerBotId: string;
    callerUuid: string;
  }): boolean {
    const sql =
      input.phase === "question"
        ? "SELECT 1 AS ok FROM cp_work_events WHERE work_id = ? AND attempt_id = ? AND kind = 'ask' AND caller_host = ? AND caller_bot_id = ? AND caller_uuid = ? LIMIT 1"
        : "SELECT 1 AS ok FROM cp_work_events WHERE work_id = ? AND attempt_id = ? AND kind IN ('result','cancelled') AND caller_host = ? AND caller_bot_id = ? AND caller_uuid = ? LIMIT 1";
    const row = this.db
      .prepare(sql)
      .get(
        input.workId,
        input.attemptId,
        normalizeIdentity(input.callerHost),
        normalizeIdentity(input.callerBotId),
        normalizeIdentity(input.callerUuid),
      ) as { ok?: number } | undefined;
    return row?.ok === 1;
  }
}
