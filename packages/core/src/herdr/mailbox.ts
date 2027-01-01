import type { Context } from "cordis";
import type { OutboxDelivery, OutboxKind, OutboxLevel } from "../outbox.js";
import type { WorkingStateCategory } from "../working-state.js";

export async function dispatchMailboxRpc(
  ctx: Context,
  method: string,
  params: Record<string, unknown>,
  currentBot: string | null,
) {
  const ref = typeof params.bot_id === "string" ? params.bot_id : method.startsWith("outbox.") ? params.botId : undefined;
  const botId = typeof ref === "string" ? ref.trim() || undefined : currentBot ?? undefined;
  switch (method) {
    case "outbox.poll": {
      if (!ctx.outbox) throw new Error("OutboxService not enabled");
      const afterCursor = Number(params.after_cursor ?? params.afterCursor ?? 0);
      const limit = Number(params.limit ?? 50);
      const includeL0 = Boolean(params.include_l0 ?? params.includeL0 ?? false);
      const unackedOnly = Boolean(params.unacked_only ?? params.unackedOnly ?? false);
      return ctx.outbox.poll({
        botId,
        afterCursor: Number.isFinite(afterCursor) && afterCursor > 0 ? afterCursor : undefined,
        limit,
        includeL0,
        unackedOnly,
      });
    }
    case "outbox.ack": {
      if (!ctx.outbox) throw new Error("OutboxService not enabled");
      const id = typeof params.id === "string" ? params.id.trim() || undefined : undefined;
      const rawCursor = params.up_to_cursor ?? params.upToCursor;
      const upToCursor =
        rawCursor !== undefined && rawCursor !== null && Number.isFinite(Number(rawCursor))
          ? Number(rawCursor)
          : undefined;
      return ctx.outbox.ack({ id, upToCursor, botId });
    }
    case "outbox.publish": {
      if (!ctx.outbox) throw new Error("OutboxService not enabled");
      if (!botId) {
        throw new Error("outbox.publish requires bot_id or an authenticated bot");
      }
      const event = await ctx.outbox.publish({
        id: typeof params.id === "string" ? params.id : undefined,
        botId,
        kind: (typeof params.kind === "string" ? params.kind : "notice") as OutboxKind,
        level: (typeof params.level === "string" ? params.level : "L1") as OutboxLevel,
        title: String(params.title ?? "Update"),
        body: String(params.body ?? ""),
        sourceId: typeof params.source_id === "string" ? params.source_id : null,
        delivery: (typeof params.delivery === "string" ? params.delivery : "herdr") as OutboxDelivery,
        platform: typeof params.platform === "string" ? params.platform : null,
        channelId:
          typeof params.channel_id === "string"
            ? params.channel_id
            : typeof params.channelId === "string"
              ? params.channelId
              : null,
        accountId:
          typeof params.account_id === "string"
            ? params.account_id
            : typeof params.accountId === "string"
              ? params.accountId
              : null,
        threadId:
          typeof params.thread_id === "string"
            ? params.thread_id
            : typeof params.threadId === "string"
              ? params.threadId
              : null,
      });
      return { ok: true, event };
    }
    case "inbox.list": {
      if (!ctx.inbox) throw new Error("InboxService not enabled");
      const status =
        typeof params.status === "string" ? params.status : "all";
      if (
        status !== "pending" &&
        status !== "claimed" &&
        status !== "done" &&
        status !== "failed" &&
        status !== "unknown" &&
        status !== "all"
      ) {
        throw new Error(`Invalid inbox status: "${status}"`);
      }
      const limit = Number(params.limit ?? 50);
      return {
        items: ctx.inbox.store.list({ botId, status, limit }),
      };
    }
    case "inbox.clear": {
      if (!ctx.inbox) throw new Error("InboxService not enabled");
      const cleared = ctx.inbox.store.clearSettled(botId);
      return {
        ok: true,
        cleared,
        scope: botId ? { botId } : { allBots: true },
        statuses: ["done", "failed"],
      };
    }
    default:
      throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  }
}

export function dispatchWorkingStateRpc(
  ctx: Context,
  method: string,
  params: Record<string, unknown>,
  currentBot: string | null,
) {
  const botId = String(params.bot_id ?? currentBot ?? "").trim();
  if (!botId) {
    throw new Error("working_state RPC requires bot_id or an authenticated bot");
  }
  const lifelineKey = String(params.lifeline_key ?? `dm:${botId}`).trim();
  const store = ctx.workingState?.store;
  if (method === "working_state.list") return { items: store?.list(botId, lifelineKey) ?? [] };
  if (!store) throw new Error("WorkingStateService not enabled");
  if (method === "working_state.clear") {
    const id = typeof params.id === "string" ? params.id.trim() : "";
    if (id) return { ok: store.remove(id) };
    return { ok: true, cleared: store.clearScope(botId, lifelineKey) };
  }
  if (method !== "working_state.set") throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  const entry = store.upsert({
    id: typeof params.id === "string" ? params.id : undefined,
    botId,
    lifelineKey,
    category: String(params.category ?? "constraint") as WorkingStateCategory,
    content: String(params.content ?? ""),
  });
  return { ok: true, entry };
}
