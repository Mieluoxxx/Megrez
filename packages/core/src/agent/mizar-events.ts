import type { Context } from "cordis";
import type { EngineEvents, EngineSubscription } from "./engine.js";
import type { ActiveSessionMeta } from "./session-context.js";

export function subscribeMizar(ctx: Context, events: EngineEvents): EngineSubscription {
  const client = ctx.mizar.client;
  const pending = new Map<string, { meta?: ActiveSessionMeta; ids: Set<string> }>();
  const awake = new Set<string>();
  const jobs = new Map<string, Set<string>>();

  function remember(sessionId: string, messageIds: string[]) {
    const entry = pending.get(sessionId) ?? { ids: new Set<string>() };
    for (const id of messageIds) entry.ids.add(id);
    const current = ctx.sessionContext.get("mizar", sessionId);
    if (current) {
      const { userId, delegatedWorkId, scheduleId, scheduleRunId, ...scope } = current;
      entry.meta = { ...scope, isOwner: current.isGroup ? false : current.isOwner };
    }
    pending.set(sessionId, entry);
  }

  function reset() {
    const sessions = new Set([...pending.keys(), ...awake]);
    for (const sid of awake) ctx.sessionContext.clear("mizar", sid);
    awake.clear();
    pending.clear();
    jobs.clear();
    for (const sid of sessions) events.sleep(sid, false);
  }

  const off = [
    client.on("agent.inbox_inserted", ({ sessionId, messageId, lane, source }) => {
      if (lane !== "next_turn") return;
      remember(sessionId, [messageId]);
      if (source === "user") events.wake(sessionId);
    }),
    client.on("agent.inbox_deferred", ({ sessionId, messageIds }) => {
      remember(sessionId, messageIds);
    }),
    client.on("agent.inbox_claimed", ({ sessionId, messageId }) => {
      pending.get(sessionId)?.ids.delete(messageId);
    }),
    client.on("agent.inbox_discarded", ({ sessionId, messageIds }) => {
      const entry = pending.get(sessionId);
      if (!entry) return;
      for (const id of messageIds) entry.ids.delete(id);
      if (!entry.ids.size && !awake.has(sessionId)) {
        pending.delete(sessionId);
        events.sleep(sessionId, false);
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
      events.wake(sessionId);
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
        events.wake(sessionId);
        return;
      }
      if (!entry?.ids.size) pending.delete(sessionId);
      events.sleep(sessionId, Boolean(canResume));
    }),
  ];
  const offExit = client.onUnexpectedExit?.(reset);
  return {
    running: (sid) => awake.has(sid),
    busy: (sid) => pending.has(sid) || awake.has(sid) || jobs.has(sid),
    dispose() {
      for (const unsubscribe of off) unsubscribe();
      offExit?.();
      reset();
    },
  };
}
