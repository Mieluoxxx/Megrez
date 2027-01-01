const GLOBAL_WORK_ID_PATTERN = /^W[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOCAL_WORK_ID_PATTERN = /^W[1-9]\d*$/;
const ATTEMPT_SEQ_PATTERN = /^[1-9]\d*$/;

const ALLOWED_FIELDS = new Set([
  "workId",
  "attemptId",
  "attemptSeq",
  "callerHost",
  "calleeHost",
  "callerBotId",
  "calleeBotId",
  "callerUuid",
  "calleeUuid",
  "kind",
  "goal",
  "text",
  "outcome",
]);

export interface WorkEvent {
  workId: string;
  attemptId: string;
  attemptSeq: number;
  callerHost: string;
  calleeHost: string;
  callerBotId: string;
  calleeBotId: string;
  callerUuid: string;
  calleeUuid: string;
  kind: "submit" | "ask" | "result" | "cancel" | "cancelled";
  goal?: string;
  text?: string;
  outcome?: "completed" | "failed";
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("WorkEvent." + field + " must be a non-empty string");
  }
  return value;
}

function requireRouteString(record: Record<string, unknown>, field: string): string {
  const value = requireString(record, field);
  if (value !== value.trim()) {
    throw new Error("WorkEvent." + field + " must not have leading or trailing whitespace");
  }
  return value;
}

function parseAttemptSeq(workId: string, attemptId: string, allowLocal: boolean): number {
  const workIdValid =
    GLOBAL_WORK_ID_PATTERN.test(workId) || (allowLocal && LOCAL_WORK_ID_PATTERN.test(workId));
  if (!workIdValid) {
    throw new Error(
      allowLocal
        ? "Work reply workId must be W followed by a UUID or W[1-9]digits"
        : "WorkEvent.workId must be W followed by a UUID",
    );
  }
  const prefix = workId + "-A";
  if (!attemptId.startsWith(prefix)) {
    throw new Error("attemptId must equal workId + '-A' + positive integer");
  }
  const rawSeq = attemptId.slice(prefix.length);
  if (!ATTEMPT_SEQ_PATTERN.test(rawSeq)) {
    throw new Error("attemptId must equal workId + '-A' + positive integer");
  }
  const seq = Number(rawSeq);
  if (!Number.isSafeInteger(seq)) throw new Error("attemptId sequence is invalid");
  return seq;
}

function optionalString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error("WorkEvent." + field + " must be a string");
  }
  return value;
}

export function parseWorkEvent(value: unknown): WorkEvent {
  if (!isRecordObject(value)) throw new Error("WorkEvent must be an object");
  for (const key of Object.keys(value)) {
    if (!ALLOWED_FIELDS.has(key)) {
      throw new Error("Unsupported WorkEvent field: " + key);
    }
  }
  const workId = requireRouteString(value, "workId");
  const attemptId = requireRouteString(value, "attemptId");
  const rawSeq = value.attemptSeq;
  if (typeof rawSeq !== "number" || !Number.isSafeInteger(rawSeq) || rawSeq < 1) {
    throw new Error("WorkEvent.attemptSeq must be a positive integer");
  }
  const attemptSeq = rawSeq;
  const callerHost = requireRouteString(value, "callerHost");
  const calleeHost = requireRouteString(value, "calleeHost");
  if (callerHost.toLowerCase() === calleeHost.toLowerCase()) {
    throw new Error("WorkEvent.callerHost and calleeHost must differ");
  }
  const callerBotId = requireRouteString(value, "callerBotId");
  const calleeBotId = requireRouteString(value, "calleeBotId");
  const callerUuid = requireRouteString(value, "callerUuid");
  const calleeUuid = requireRouteString(value, "calleeUuid");
  const rawKind = value.kind;
  let kind: "submit" | "ask" | "result" | "cancel" | "cancelled";
  if (rawKind === "submit") kind = "submit";
  else if (rawKind === "ask") kind = "ask";
  else if (rawKind === "result") kind = "result";
  else if (rawKind === "cancel") kind = "cancel";
  else if (rawKind === "cancelled") kind = "cancelled";
  else throw new Error("WorkEvent.kind is invalid");
  const goal = optionalString(value, "goal");
  const text = optionalString(value, "text");
  const rawOutcome = value.outcome;
  let outcome: "completed" | "failed" | undefined = undefined;
  if (rawOutcome === "completed") outcome = "completed";
  else if (rawOutcome === "failed") outcome = "failed";
  else if (rawOutcome !== undefined) throw new Error("WorkEvent.outcome is invalid");
  if (goal !== undefined && kind !== "submit") {
    throw new Error("WorkEvent.goal is only valid for submit");
  }
  const parsedAttemptSeq = parseAttemptSeq(workId, attemptId, false);
  if (parsedAttemptSeq !== attemptSeq) {
    throw new Error("WorkEvent.attemptId must equal workId + '-A' + attemptSeq");
  }
  if (kind === "submit") {
    if (goal === undefined || goal.trim().length === 0) {
      throw new Error("WorkEvent.goal is required for submit");
    }
    if (attemptSeq > 1 && (text === undefined || text.trim().length === 0)) {
      throw new Error("WorkEvent.text is required for submit answers");
    }
    if (outcome !== undefined) throw new Error("WorkEvent.outcome is only valid for result");
  } else if (kind === "ask") {
    if (text === undefined || text.trim().length === 0) {
      throw new Error("WorkEvent.text is required for ask");
    }
    if (outcome !== undefined) throw new Error("WorkEvent.outcome is only valid for result");
  } else if (kind === "result") {
    if (text === undefined || text.trim().length === 0) {
      throw new Error("WorkEvent.text is required for result");
    }
    if (outcome === undefined) throw new Error("WorkEvent.outcome is required for result");
  } else if (kind === "cancel") {
    if (text === undefined || text.trim().length === 0) {
      throw new Error("WorkEvent.text is required for cancel");
    }
    if (outcome !== undefined) throw new Error("WorkEvent.outcome is only valid for result");
  } else if (outcome !== undefined) {
    throw new Error("WorkEvent.outcome is only valid for result");
  }
  const event: WorkEvent = {
    workId,
    attemptId,
    attemptSeq,
    callerHost,
    calleeHost,
    callerBotId,
    calleeBotId,
    callerUuid,
    calleeUuid,
    kind,
  };
  if (goal !== undefined) event.goal = goal;
  if (text !== undefined) event.text = text;
  if (outcome !== undefined) event.outcome = outcome;
  return event;
}

export function workEventKey(event: WorkEvent): string {
  return JSON.stringify([event.workId, event.attemptId, event.kind]);
}

export interface WorkReplyRequest {
  roomId: string;
  callerBotId: string;
  callerUuid: string;
  workId: string;
  attemptId: string;
  phase: "question" | "result";
  text: string;
  remoteWorkId: boolean;
}

export function parseWorkReplyRequest(value: unknown): WorkReplyRequest {
  if (!isRecordObject(value)) throw new Error("Work reply must be an object");
  const allowed = new Set([
    "roomId",
    "callerBotId",
    "callerUuid",
    "workId",
    "attemptId",
    "phase",
    "text",
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error("Unsupported work reply field: " + key);
  }
  const roomId = value.roomId;
  const callerBotId = value.callerBotId;
  const callerUuid = value.callerUuid;
  const workId = value.workId;
  const attemptId = value.attemptId;
  const phase = value.phase;
  const text = value.text;
  if (
    typeof roomId !== "string" ||
    !roomId ||
    roomId !== roomId.trim() ||
    typeof callerBotId !== "string" ||
    !callerBotId ||
    callerBotId !== callerBotId.trim() ||
    typeof callerUuid !== "string" ||
    !callerUuid ||
    callerUuid !== callerUuid.trim() ||
    typeof workId !== "string" ||
    !workId ||
    typeof attemptId !== "string" ||
    !attemptId ||
    typeof phase !== "string" ||
    typeof text !== "string" ||
    !text.trim()
  ) {
    throw new Error("Work reply fields must be non-empty strings without surrounding whitespace");
  }
  if (phase !== "question" && phase !== "result") {
    throw new Error("Work reply phase must be question or result");
  }
  parseAttemptSeq(workId, attemptId, true);
  return {
    roomId,
    callerBotId,
    callerUuid,
    workId,
    attemptId,
    phase,
    text,
    remoteWorkId: GLOBAL_WORK_ID_PATTERN.test(workId),
  };
}
