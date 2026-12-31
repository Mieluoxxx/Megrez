import type { Context } from "cordis";
import type { MegrezBotConfig } from "../config.js";
import { sessionModelStatus } from "../bot-config/models.js";
import { effortCommand, modelCommand } from "../bot-config/settings.js";
import { formatProviderModel } from "../team.js";

export function resolveControlBot(ctx: Context, ref?: unknown): MegrezBotConfig {
  if (typeof ref === "string" && ref.trim()) {
    const found = ctx.team?.findBotByRef(ref);
    if (!found) throw new Error(`Bot "${ref}" not found.`);
    return found;
  }
  return ctx.team?.getDefaultBot() ?? { id: "chief", name: "Chief", role: "Chief of Staff" };
}

export async function listControlBots(ctx: Context) {
  const bots = ctx.team?.listBots() ?? [resolveControlBot(ctx)];
  const info = ctx.mizar?.isRunning ? await ctx.mizar.client.info().catch(() => null) : null;
  const rows = await Promise.all(
    bots.map(async (b) => {
      const dmKey = `dm:${b.id}`;
      const life = ctx.lifeline.getLifeline(dmKey);
      const { provider, model, effort } = sessionModelStatus(ctx, dmKey, b, info);
      let contextRatio: number;
      if (b.engine === "agy") {
        const pressure = ctx.agy?.getContextPressure(life?.activeSessionId);
        contextRatio = pressure ? pressure.estimatedTokens / pressure.contextWindow : 0;
      } else {
        contextRatio = (await ctx.lifeline.getContextPressure(dmKey))?.ratio ?? 0;
      }
      const live =
        typeof ctx.team?.getBotLiveStatusDetail === "function"
          ? ctx.team.getBotLiveStatusDetail(b.id)
          : null;
      const fallbackBusy = Boolean(ctx.lifeline.isBusy?.(dmKey));
      const fallbackStatus =
        ctx.team?.getBotLiveStatus?.(b.id) ?? (fallbackBusy ? "working" : "idle");
      const queueLength = live?.queuedCount ?? ctx.lifeline.getQueueLength(dmKey);
      return {
        id: b.id,
        uuid: b.uuid ?? null,
        name: b.name,
        role: b.role ?? "",
        profile: b.profile ?? (ctx.team?.isMainBot(b.id) ? "main" : "custom"),
        isMain: Boolean(ctx.team?.isMainBot(b.id)),
        private: Boolean(b.private),
        status: live?.status ?? fallbackStatus,
        primaryState: live?.primaryState ?? (fallbackBusy ? "working" : "idle"),
        substate: live?.substate ?? (fallbackBusy ? "think" : null),
        activeCount: live?.activeCount ?? (fallbackBusy ? 1 : 0),
        queuedCount: queueLength,
        activeSessions: live?.activeSessions ?? (fallbackBusy ? [dmKey] : []),
        severity: live?.severity ?? null,
        ...(live?.reason ? { statusReason: live.reason } : {}),
        dmDoneAt: live?.dmDoneAt ?? (ctx.lifeline.getBotDmDoneAt?.(b.id) ?? 0),
        lifelineKey: dmKey,
        partNumber: life?.activePartNumber ?? 1,
        archivedParts: life?.segments.length ?? 0,
        queueLength,
        contextRatio,
        effort,
        model: formatProviderModel(provider, model),
        cwd: b.cwd ?? ctx.lifeline.workspaceRoot,
        usage: ctx.lifeline.getUsageStats(dmKey),
      };
    }),
  );
  return { ok: true, bots: rows };
}

export async function controlBotConfig(
  ctx: Context,
  pathname: string,
  bot: MegrezBotConfig,
  body?: Record<string, unknown>,
) {
  const base = { ok: true, botId: bot.id, botName: bot.name };
  if (pathname === "/effort") {
    const level = typeof body?.level === "string" ? body.level.trim() : "";
    return { ...base, ...await effortCommand(ctx, bot, level) };
  }
  const query = typeof body?.query === "string" ? body.query.trim() : "";
  const result = await modelCommand(ctx, bot, query);
  const model = {
    ...base,
    provider: result.effective.provider ?? "default",
    model: result.effective.model ?? "default",
  };
  if (body) return { ...model, reset: result.reset };
  return {
    ...model,
    override: result.selection,
    defaultProvider: result.defaults.provider ?? "default",
    defaultModel: result.defaults.model ?? "default",
    catalog: result.catalog.map((m, i) => ({ index: i + 1, ...m })),
  };
}
