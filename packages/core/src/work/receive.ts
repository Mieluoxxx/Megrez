import type { Context } from "cordis";

import type { CoordinationStore, DelegatedWorkRecord } from "../coordination.js";
import { Logger } from "../runtime.js";
import { parseWorkEvent, type WorkEvent } from "./protocol.js";

const logger = new Logger("megrez:work-receive");

export interface WorkReceiver {
  ctx: Context;
  coordination: CoordinationStore;
  execute: (work: DelegatedWorkRecord, prompt: string) => void;
  notify: (work: DelegatedWorkRecord, phase: "question" | "result") => Promise<void>;
}

type WorkEventRole = "origin" | "executor";

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizedHost(value: unknown): string {
  return trimmed(value).toLowerCase();
}

function normalizedUuid(value: unknown): string {
  return trimmed(value).toLowerCase();
}

function localHostId(host: WorkReceiver): string {
  const value = normalizedHost(host.ctx.federation?.hostId);
  if (!value) throw new Error("Federation host identity is unavailable");
  return value;
}

function requestControlPlaneSync(host: WorkReceiver): void {
  host.ctx.federation?.scheduleControlPlaneSync();
}

function resolveRole(event: WorkEvent, localHost: string): WorkEventRole {
  const callerHost = normalizedHost(event.callerHost);
  const calleeHost = normalizedHost(event.calleeHost);
  if (callerHost === calleeHost) {
    throw new Error("Work event callerHost and calleeHost must differ");
  }
  if (event.kind === "submit" || event.kind === "cancel") {
    if (localHost !== calleeHost) {
      throw new Error(`Work event ${event.kind} is not addressed to the local host`);
    }
    return "executor";
  }
  if (event.kind === "ask" || event.kind === "result" || event.kind === "cancelled") {
    if (localHost !== callerHost) {
      throw new Error(`Work event ${event.kind} is not addressed to the local origin host`);
    }
    return "origin";
  }
  throw new Error(`Unsupported work event kind: ${String(event.kind)}`);
}

function assertLocalTargetBot(
  host: WorkReceiver,
  botId: unknown,
  botUuid: unknown,
  label: "caller" | "callee",
): void {
  const id = trimmed(botId);
  const uuid = trimmed(botUuid);
  if (!id || !uuid) {
    throw new Error(`Work ${label} bot identity is incomplete`);
  }
  const team = host.ctx.team;
  if (!team) throw new Error("Team service unavailable");
  const byId = team.getBot(id);
  const byUuid = team.getBotByUuid(uuid);
  if (!byId || !byUuid || byId.id !== byUuid.id) {
    throw new Error(`Work ${label} bot "${id}" UUID does not match the local registry`);
  }
  const registeredUuid = trimmed(byId.uuid);
  if (!registeredUuid || normalizedUuid(registeredUuid) !== normalizedUuid(uuid)) {
    throw new Error(`Work ${label} bot "${id}" UUID does not match the local registry`);
  }
  if (byId.private === true) {
    throw new Error(`Work ${label} bot "${id}" is private`);
  }
}

function assertWorkMatchesEvent(
  work: DelegatedWorkRecord,
  event: WorkEvent,
  role: WorkEventRole,
): void {
  if (trimmed(work.id) !== trimmed(event.workId)) {
    throw new Error("Work id does not match event");
  }
  if (work.remoteRole !== role) {
    throw new Error(`Work ${work.id} is not a remote ${role} projection`);
  }
  const workCallerHost = normalizedHost(work.callerHost);
  const workCalleeHost = normalizedHost(work.calleeHost);
  if (!workCallerHost || !workCalleeHost) {
    throw new Error(`Work ${work.id} is missing host binding`);
  }
  if (
    workCallerHost !== normalizedHost(event.callerHost) ||
    workCalleeHost !== normalizedHost(event.calleeHost)
  ) {
    throw new Error(`Work ${work.id} host binding does not match event`);
  }
  if (
    trimmed(work.callerBotId) !== trimmed(event.callerBotId) ||
    trimmed(work.calleeBotId) !== trimmed(event.calleeBotId)
  ) {
    throw new Error(`Work ${work.id} bot binding does not match event`);
  }
  if (!trimmed(work.callerUuid) || !trimmed(work.calleeUuid)) {
    throw new Error(`Work ${work.id} is missing UUID binding`);
  }
  if (
    normalizedUuid(work.callerUuid) !== normalizedUuid(event.callerUuid) ||
    normalizedUuid(work.calleeUuid) !== normalizedUuid(event.calleeUuid)
  ) {
    throw new Error(`Work ${work.id} UUID binding does not match event`);
  }
}

function assertRecoveredExecutorWork(
  host: WorkReceiver,
  work: DelegatedWorkRecord,
  localHost: string,
  validateLocalBot: boolean,
): string {
  if (work.remoteRole !== "executor") {
    throw new Error(`Work ${work.id} is not a remote executor projection`);
  }
  const callerHost = normalizedHost(work.callerHost);
  const calleeHost = normalizedHost(work.calleeHost);
  if (!callerHost || !calleeHost || callerHost === calleeHost) {
    throw new Error(`Work ${work.id} has invalid host binding`);
  }
  if (calleeHost !== localHost) {
    throw new Error(`Work ${work.id} is not addressed to the local host`);
  }
  if (!trimmed(work.callerBotId) || !trimmed(work.calleeBotId)) {
    throw new Error(`Work ${work.id} is missing bot binding`);
  }
  if (!trimmed(work.callerUuid) || !trimmed(work.calleeUuid)) {
    throw new Error(`Work ${work.id} is missing UUID binding`);
  }
  if (validateLocalBot) {
    assertLocalTargetBot(host, work.calleeBotId, work.calleeUuid, "callee");
  }
  const workId = trimmed(work.id);
  const attemptId = trimmed(work.attemptId);
  if (!workId || !attemptId) {
    throw new Error(`Work ${work.id} is missing attempt binding`);
  }
  if (typeof work.attemptSeq === "number") {
    if (
      !Number.isInteger(work.attemptSeq) ||
      work.attemptSeq < 1 ||
      attemptId !== `${workId}-A${work.attemptSeq}`
    ) {
      throw new Error(`Work ${work.id} has invalid attempt binding`);
    }
  } else {
    const prefix = `${workId}-A`;
    if (!attemptId.startsWith(prefix) || !/^[1-9]\d*$/.test(attemptId.slice(prefix.length))) {
      throw new Error(`Work ${work.id} has invalid attempt binding`);
    }
  }
  return attemptId;
}

function submitPrompt(event: WorkEvent): string {
  return event.attemptSeq === 1 ? trimmed(event.goal) : trimmed(event.text);
}

function recoveredPrompt(work: DelegatedWorkRecord): string {
  const goal = typeof work.goal === "string" ? work.goal.trim() : "";
  if (!goal) throw new Error(`Work ${work.id} is missing goal`);
  const seq = typeof work.attemptSeq === "number" ? work.attemptSeq : 1;
  if (seq > 1) {
    const answer = typeof work.answer === "string" ? work.answer.trim() : "";
    if (answer) return answer;
  }
  return goal;
}

function handleSubmit(host: WorkReceiver, event: WorkEvent): void {
  const prompt = submitPrompt(event);
  const existing = host.coordination.getWork(event.workId);
  if (existing) {
    assertWorkMatchesEvent(existing, event, "executor");
  } else if (event.attemptSeq !== 1) {
    throw new Error("First submit for a remote work must use attempt sequence 1");
  }
  const imported = host.coordination.importRemoteAttempt(event);
  if (!imported) return;
  assertWorkMatchesEvent(imported, event, "executor");
  if (!host.coordination.claimRemoteExecution(event.workId, event.attemptId)) return;
  const current = host.coordination.getWork(event.workId);
  if (!current || trimmed(current.attemptId) !== trimmed(event.attemptId)) return;
  assertWorkMatchesEvent(current, event, "executor");
  host.execute(current, prompt);
  requestControlPlaneSync(host);
}

async function handleCancel(host: WorkReceiver, event: WorkEvent): Promise<void> {
  const existing = host.coordination.getWork(event.workId);
  if (existing) {
    assertWorkMatchesEvent(existing, event, "executor");
  }
  const imported = host.coordination.importRemoteAttempt(event);
  if (!imported) return;
  assertWorkMatchesEvent(imported, event, "executor");
  const locked = host.coordination.beginWorkCancellation(
    event.workId,
    event.attemptId,
    event.text,
  );
  if (!locked.locked) return;
  const confirmed = await host.ctx.lifeline.cancelDelegatedAttempt(
    event.workId,
    event.attemptId,
  );
  if (!confirmed) {
    throw new Error(
      `Work ${event.workId} attempt ${event.attemptId} cancellation exit is not confirmed`,
    );
  }
  const finalized = host.coordination.finalizeWorkCancelled(
    event.workId,
    event.attemptId,
  );
  if (!finalized.ok || !finalized.work) {
    throw new Error(
      finalized.error ??
        `Work ${event.workId} attempt ${event.attemptId} cancellation could not be finalized`,
    );
  }
  requestControlPlaneSync(host);
}

function isCliOrigin(work: DelegatedWorkRecord): boolean {
  return trimmed(work.callerLifelineKey) === `cli-work:${trimmed(work.callerBotId)}`;
}

async function notifyOriginOnce(
  host: WorkReceiver,
  work: DelegatedWorkRecord,
  phase: "question" | "result",
  attemptId: string,
): Promise<void> {
  if (isCliOrigin(work)) return;
  const keyAttemptId = trimmed(attemptId);
  if (!keyAttemptId || trimmed(work.attemptId) !== keyAttemptId) return;
  if (!host.coordination.claimRemoteNotice(work.id, keyAttemptId, phase)) return;
  await host.notify(work, phase);
  host.coordination.finishRemoteNotice(work.id, keyAttemptId, phase);
}

async function handleOriginEvent(host: WorkReceiver, event: WorkEvent): Promise<void> {
  const existing = host.coordination.getWork(event.workId);
  if (!existing) {
    throw new Error(`Work ${event.workId} not found for remote ${event.kind}`);
  }
  assertWorkMatchesEvent(existing, event, "origin");
  const eventAttemptId = trimmed(event.attemptId);
  if (event.kind === "ask") {
    const question = trimmed(event.text);
    const result = host.coordination.markWaitingAsk(event.workId, question, event.attemptId);
    if (result.ok) {
      await notifyOriginOnce(host, result.work, "question", event.attemptId);
      return;
    }
    const current = host.coordination.getWork(event.workId);
    if (
      current &&
      trimmed(current.attemptId) === eventAttemptId &&
      current.status === "waiting_ask" &&
      trimmed(current.question) === question
    ) {
      await notifyOriginOnce(host, current, "question", event.attemptId);
    }
    return;
  }
  if (event.kind === "result") {
    const status = event.outcome === "failed" ? "failed" : "completed";
    const resultText = typeof event.text === "string" ? event.text : "";
    if (
      existing.status === "cancelling" &&
      trimmed(existing.attemptId) === eventAttemptId
    ) {
      const finalized = host.coordination.finalizeWorkCancelled(
        event.workId,
        event.attemptId,
      );
      if (!finalized.ok || !finalized.work) {
        throw new Error(
          finalized.error ??
            `Work ${event.workId} attempt ${event.attemptId} cancellation could not be finalized`,
        );
      }
      await notifyOriginOnce(host, finalized.work, "result", event.attemptId);
      return;
    }
    const settled = host.coordination.settleWork(
      event.workId,
      status,
      resultText,
      event.attemptId,
    );
    if (settled.settled && settled.work) {
      await notifyOriginOnce(host, settled.work, "result", event.attemptId);
      return;
    }
    const current = host.coordination.getWork(event.workId);
    if (!current || trimmed(current.attemptId) !== eventAttemptId) return;
    if (current.status === "cancelled") {
      await notifyOriginOnce(host, current, "result", event.attemptId);
      return;
    }
    if (current.status === status) {
      const currentText = typeof current.resultText === "string" ? current.resultText : "";
      if (currentText === resultText) {
        await notifyOriginOnce(host, current, "result", event.attemptId);
      }
    }
    return;
  }
  if (event.kind === "cancelled") {
    if (trimmed(existing.attemptId) !== eventAttemptId) return;
    if (existing.status === "cancelling") {
      const finalized = host.coordination.finalizeWorkCancelled(
        event.workId,
        event.attemptId,
      );
      if (!finalized.ok || !finalized.work) {
        throw new Error(
          finalized.error ??
            `Work ${event.workId} attempt ${event.attemptId} cancellation could not be finalized`,
        );
      }
      await notifyOriginOnce(host, finalized.work, "result", event.attemptId);
      return;
    }
    if (existing.status === "cancelled") {
      await notifyOriginOnce(host, existing, "result", event.attemptId);
    }
    return;
  }
  throw new Error(`Unsupported origin work event kind: ${String(event.kind)}`);
}

export async function receiveWork(host: WorkReceiver, rawEvent: WorkEvent): Promise<void> {
  const event = parseWorkEvent(rawEvent);
  const localHost = localHostId(host);
  const role = resolveRole(event, localHost);
  if (role === "executor") {
    assertLocalTargetBot(host, event.calleeBotId, event.calleeUuid, "callee");
    if (event.kind === "submit") {
      handleSubmit(host, event);
    } else if (event.kind === "cancel") {
      await handleCancel(host, event);
    } else {
      throw new Error(`Work event ${event.kind} cannot target an executor host`);
    }
  } else {
    assertLocalTargetBot(host, event.callerBotId, event.callerUuid, "caller");
    if (event.kind === "ask" || event.kind === "result" || event.kind === "cancelled") {
      await handleOriginEvent(host, event);
    } else {
      throw new Error(`Work event ${event.kind} cannot target an origin host`);
    }
  }
}

export async function recoverWork(host: WorkReceiver): Promise<void> {
  const localHost = localHostId(host);
  const recovered = host.coordination.recoverRemoteExecutions();
  for (const work of recovered) {
    if (work.status !== "cancelling" && work.status !== "open") continue;
    const attemptId = trimmed(work.attemptId);
    try {
      if (work.status === "cancelling") {
        assertRecoveredExecutorWork(host, work, localHost, false);
        const confirmed = await host.ctx.lifeline.cancelDelegatedAttempt(
          work.id,
          attemptId,
        );
        if (!confirmed) {
          logger.warn(
            `Recovered work ${work.id} attempt ${attemptId} cancellation remains unconfirmed`,
          );
          continue;
        }
        const finalized = host.coordination.finalizeWorkCancelled(
          work.id,
          attemptId,
        );
        if (!finalized.ok) {
          logger.warn(
            `Recovered work ${work.id} attempt ${attemptId} cancellation could not be finalized: ${finalized.error ?? "unknown error"}`,
          );
        }
        continue;
      }
      const validatedAttemptId = assertRecoveredExecutorWork(
        host,
        work,
        localHost,
        true,
      );
      const prompt = recoveredPrompt(work);
      if (!host.coordination.claimRemoteExecution(work.id, validatedAttemptId)) {
        continue;
      }
      const current = host.coordination.getWork(work.id);
      if (
        !current ||
        trimmed(current.attemptId) !== validatedAttemptId ||
        current.status !== "open"
      ) {
        continue;
      }
      assertRecoveredExecutorWork(host, current, localHost, true);
      host.execute(current, prompt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`Recovered work ${work.id} failed isolated recovery: ${message}`);
      if (work.status === "open" && attemptId) {
        try {
          const settled = host.coordination.settleWork(
            work.id,
            "failed",
            `Recovery failed: ${message}`,
            attemptId,
          );
          if (!settled.settled) {
            logger.warn(
              `Recovered work ${work.id} attempt ${attemptId} could not record recovery failure`,
            );
          }
        } catch (settleErr) {
          logger.warn(
            `Recovered work ${work.id} attempt ${attemptId} recovery failure record threw: ${settleErr instanceof Error ? settleErr.message : String(settleErr)}`,
          );
        }
      }
    }
  }
  if (recovered.length > 0) requestControlPlaneSync(host);
}
