import type { ScheduleService } from "../schedules.js";

export function dispatchScheduleRpc(
  schedules: ScheduleService | undefined,
  method: string,
  params: Record<string, unknown>,
  botId: string | null,
) {
  if (method === "schedules.list") {
    return { items: schedules?.listSummaries({ includeDisabled: params.all !== false }) ?? [] };
  }
  if (method === "schedules.create") {
    if (!schedules) throw new Error("ScheduleService not enabled");
    const item = schedules.createJob({
      ...params,
      prompt: String(params.prompt ?? ""),
      bot: typeof params.bot === "string" ? params.bot : botId ?? undefined,
    });
    return { ok: true, item, items: schedules.listSummaries({ includeDisabled: true }) };
  }
  const { id: rawId, ...patch } = params;
  const id = String(rawId ?? "").trim();
  if (!id) throw new Error("schedule id is required");
  if (method === "schedules.runs") {
    return { runs: schedules?.listRuns(id, Number(params.limit ?? 20)) ?? [] };
  }
  if (!schedules) throw new Error("ScheduleService not enabled");
  switch (method) {
    case "schedules.update": {
      const item = schedules.updateJob(id, patch);
      return { ok: true, item, items: schedules.listSummaries({ includeDisabled: true }) };
    }
    case "schedules.delete": {
      const ok = schedules.deleteJob(id);
      return { ok, items: schedules.listSummaries({ includeDisabled: true }) };
    }
    case "schedules.run":
      return schedules.runNow(id);
    default:
      throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  }
}
