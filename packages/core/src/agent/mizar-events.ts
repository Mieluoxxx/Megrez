import type { Context } from "cordis";
import type { EngineEvents, EngineSubscription } from "./engine.js";
import type { ActiveSessionMeta } from "./session-context.js";

export function subscribeMizar(ctx: Context, events: EngineEvents): EngineSubscription {
  const client = ctx.mizar.client;
  const pending = new Map<string, { meta: ActiveSessionMeta; ids: Set<string> }>();
  const awake = new Set<string>();
  const jobs = new Map<string, Set<string>>();
  const off = [
    client.on("agent.inbox_deferred", ({ sessionId, messageIds }) => {
      const current = ctx.sessionContext.get("mizar", sessionId);
      if (!current) return;
      const ids = pending.get(sessionId)?.ids ?? new Set<string>();
      for (const id of messageIds) ids.add(id);
      const { userId, delegatedWorkId, scheduleId, scheduleRunId, ...scope } = current;
      pending.set(sessionId, { ids, meta: { ...scope, isOwner: current.isGroup ? false : current.isOwner } });
    }),
    client.on("agent.inbox_discarded", ({ sessionId, messageIds }) => {
      const entry = pending.get(sessionId);
      if (!entry) return;
      for (const id of messageIds) entry.ids.delete(id);
      if (!entry.ids.size && !awake.has(sessionId)) pending.delete(sessionId);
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
      if (!meta?.lifelineKey) return;
      awake.add(sessionId);
      ctx.sessionContext.set("mizar", sessionId, meta);
      events.wake(meta.lifelineKey, meta.botId);
    }),
    client.on("agent.turn_end", ({ sessionId, runId, canResume }) => {
      events.activity(sessionId);
      if (runId !== null || !awake.delete(sessionId)) return;
      const meta = pending.get(sessionId)?.meta;
      pending.delete(sessionId);
      ctx.sessionContext.clear("mizar", sessionId);
      if (meta?.lifelineKey) events.sleep(meta.lifelineKey, sessionId, Boolean(canResume));
    }),
  ];
  return {
    busy: (sid) => pending.has(sid) || awake.has(sid) || jobs.has(sid),
    dispose() {
      for (const unsubscribe of off) unsubscribe();
      for (const sid of awake) ctx.sessionContext.clear("mizar", sid);
      awake.clear();
      pending.clear();
      jobs.clear();
    },
  };
}
