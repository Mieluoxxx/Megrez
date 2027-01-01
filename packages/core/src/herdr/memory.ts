import { channelScope } from "../group-memory/store.js";
import type { Context } from "cordis";

export function dispatchMemoryRpc(
  ctx: Context,
  botId: string,
  method: string,
  params: Record<string, unknown>,
) {
  const memory = ctx.megrezMemory;
  if (method === "memory.overview") {
    return memory?.getStructuredOverview(botId) ?? {
      botId, own: { resident: [], topics: [] }, global: { resident: [], topics: [] }, proposals: [],
    };
  }
  if (!memory) {
    return method === "memory.tidy"
      ? { ok: false, changes: 0, note: "Memory service disabled" }
      : { ok: false, reason: "Memory service disabled" };
  }
  const actor = "owner@ui";
  switch (method) {
    case "memory.groups": {
      const groups = memory.index.groups;
      const channels = groups.channels(botId);
      const channel = String(params.channel ?? channels[0] ?? "");
      if (!channel) return { channels, channel, topics: [], decisions: [] };
      if (!channels.includes(channel)) throw new Error("Unknown channel");
      return { channels, channel, ...groups.manage(channelScope(botId, channel), params) };
    }
    case "memory.forget":
    case "memory.pin": {
      const scope = params.scope === "global" ? "team" : "bot";
      const targetId = scope === "bot" ? botId : undefined;
      if (method === "memory.forget") {
        const match = String(params.match ?? params.id ?? "").trim();
        if (!match) return { ok: false, reason: "match is required" };
        return memory.forgetEntry({ scope, targetId, match, actor });
      }
      const match = String(params.id ?? params.match ?? "").trim();
      return memory.pinEntry({ scope, targetId, match, pinned: Boolean(params.pinned), actor });
    }
    case "memory.move":
      return memory.moveEntryBetweenScopes({
        botId,
        from: params.from === "global" ? "global" : "own",
        to: params.to === "global" ? "global" : "own",
        match: String(params.id ?? params.match ?? ""),
        actor,
      });
    case "memory.tidy":
      return memory.runTidy({ botId, scope: typeof params.scope === "string" ? params.scope : undefined, actor });
    case "proposals.apply":
    case "proposals.reject": {
      const id = String(params.id ?? "").trim();
      if (!id) return { ok: false, reason: "Proposal id is required" };
      if (method === "proposals.apply") return memory.reviewProposal(id, "approve", actor);
      return memory.reviewProposal(id, "reject", actor, typeof params.note === "string" ? params.note : undefined);
    }
    default:
      throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  }
}
