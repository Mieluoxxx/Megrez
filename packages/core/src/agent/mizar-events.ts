import type { Context } from "cordis";
import type { EngineEvents, EngineSubscription } from "./engine.js";
import type { ActiveSessionMeta } from "./session-context.js";

export function subscribeMizar(ctx: Context, events: EngineEvents): EngineSubscription {
  const client = ctx.mizar.client;
  const pending = new Map<string, { meta?: ActiveSessionMeta; ids: Set<string> }>();
  const awake = new Set<string>();
  const reserved = new Set<string>();
  const jobs = new Map<string, Set<string>>();

  function signalWake(sessionId: string) {
    reserved.add(sessionId);
    events.wake(sessionId);
  }

  function signalSleep(sessionId: string, canResume: boolean) {
    reserved.delete(sessionId);
    events.sleep(sessionId, canResume);
  }

  function remember(sessionId: string, messageIds: string[]) {
    const entry = pending.get(sessionId) ?? { ids: new Set<string>() };
    for (const id of messageIds) entry.ids.add(id);
    const current = ctx.sessionContext.get("mizar", sessionId);
    if (current) {
      const {
        userId,
        accountId,
        chiefAuthority,
        delegationRole,
        delegatedWorkId,
        delegatedAttemptId,
        scheduleId,
        scheduleRunId,
        ...scope
      } = current;
      entry.meta = {
        ...scope,
        isMainBot: scope.botId ? ctx.team?.isMainBot(scope.botId) === true : false,
        isOwner: false,
        allowHostToolsInGroup: false,
      };
    }
    pending.set(sessionId, entry);
  }

  function reset() {
    const sessions = new Set([
      ...pending.keys(),
      ...awake,
      ...reserved,
      ...jobs.keys(),
    ]);
    for (const sid of sessions) ctx.sessionContext.clear("mizar", sid);
    awake.clear();
    reserved.clear();
    pending.clear();
    jobs.clear();
    for (const sid of sessions) events.sleep(sid, false);
  }

  const off = [
    client.on("agent.inbox_inserted", ({ sessionId, messageId, lane, source }) => {
      if (lane !== "next_turn") return;
      remember(sessionId, [messageId]);
      if (source === "user") signalWake(sessionId);
    }),
    client.on("agent.inbox_deferred", ({ sessionId, messageIds }) => {
      remember(sessionId, messageIds);
    }),
    client.on("agent.inbox_claimed", ({ sessionId, messageId }) => {
      pending.get(sessionId)?.ids.delete(messageId);
    }),
    client.on("agent.inbox_discarded", ({ sessionId, messageIds }) => {
      const entry = pending.get(sessionId);
      if (!entry) {
        if (reserved.has(sessionId) && !awake.has(sessionId)) {
          signalSleep(sessionId, false);
        }
        return;
      }
      for (const id of messageIds) entry.ids.delete(id);
      if (!entry.ids.size && !awake.has(sessionId)) {
        pending.delete(sessionId);
        signalSleep(sessionId, false);
      }
    }),
    client.on("agent.usage", ({ sessionId, usage }) => {
      events.activity(sessionId, usage);
    }),
    client.on("job.started", ({ sessionId, job }) => {
      const active = jobs.get(sessionId) ?? new Set<string>();
      active.add(job.id);
      jobs.set(sessionId, active);
      events.activity(sessionId);
    }),
    client.on("job.finished", ({ sessionId, job }) => {
      const active = jobs.get(sessionId);
      active?.delete(job.id);
      if (!active?.size) jobs.delete(sessionId);
      events.activity(sessionId);
    }),
    client.on("handoff.end", (ev) => {
      if (ev.outcome === "sealed") events.sealed(ev.sessionId, ev.title, ev.summaryPreview);
    }),
    client.on("agent.turn_start", ({ sessionId, runId }) => {
      events.activity(sessionId);
      if (runId !== null) return;
      const meta = pending.get(sessionId)?.meta;
      awake.add(sessionId);
      if (meta) ctx.sessionContext.set("mizar", sessionId, meta);
      signalWake(sessionId);
    }),
    client.on("agent.turn_end", ({ sessionId, runId, reason, canResume }) => {
      events.activity(sessionId);
      if (runId === null) {
        if (!awake.delete(sessionId)) return;
        ctx.sessionContext.clear("mizar", sessionId);
      } else if (awake.has(sessionId)) {
        return;
      }
      const entry = pending.get(sessionId);
      if (entry?.ids.size && reason === "completed") {
        signalWake(sessionId);
        return;
      }
      if (!entry?.ids.size) pending.delete(sessionId);
      signalSleep(sessionId, Boolean(canResume));
    }),
  ];
  const offExit = client.onUnexpectedExit?.(reset);
  return {
    running: (sid) => awake.has(sid),
    holdsTurn: (sid) => awake.has(sid) || reserved.has(sid),
    busy: (sid) =>
      pending.has(sid) ||
      awake.has(sid) ||
      reserved.has(sid) ||
      jobs.has(sid),
    dispose() {
      for (const unsubscribe of off) unsubscribe();
      offExit?.();
      reset();
    },
  };
}
