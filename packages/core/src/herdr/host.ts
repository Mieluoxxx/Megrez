import type { Context } from "cordis";

export function hostInfo(ctx: Context, port: number) {
  if (ctx.federation) {
    return ctx.federation.buildLocalHostDoc();
  }
  const hostId = "local";
  const bots = (ctx.team?.listBots() ?? []).map((b) => {
    const live = ctx.team?.getBotLiveStatusDetail(b.id);
    return {
      id: b.id,
      ...(b.uuid ? { uuid: b.uuid } : {}),
      address: `${b.id}@${hostId}`,
      hostId,
      name: b.name || b.id,
      engine: b.engine ?? "mizar",
      role: b.role ?? "",
      profile: b.profile ?? (ctx.team?.isMainBot(b.id) ? "main" : "custom"),
      isMain: Boolean(ctx.team?.isMainBot(b.id)),
      private: Boolean(b.private),
      status: live?.status ?? "idle",
      primaryState: live?.primaryState ?? "idle",
      substate: live?.substate ?? null,
      activeCount: live?.activeCount ?? 0,
      queuedCount: live?.queuedCount ?? 0,
      activeSessions: live?.activeSessions ?? [],
      severity: live?.severity ?? null,
      ...(live?.reason ? { statusReason: live.reason } : {}),
      dmDoneAt: live?.dmDoneAt ?? 0,
      cwd: b.cwd ?? ctx.lifeline.workspaceRoot,
      model: b.model ?? "default",
      lastActiveAt: ctx.lifeline.getBotLastActiveAt(b.id),
    };
  });
  return {
    version: 1,
    host_id: hostId,
    port,
    bots,
    rooms: [],
  };
}
