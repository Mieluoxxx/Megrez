import type { Context } from "cordis";
import type { EmbeddingInputGuard } from "../input-guard.js";
import { readReleaseProvenance, TASKS_BRIDGE_CONTRACT_VERSION } from "../release.js";
import { hostEngineStatus } from "../bot-config/models.js";
import { resolveControlBot } from "./bots.js";

export async function controlStatus(ctx: Context, startedAtMs: number) {
  const channels = ctx.bots.map((b) => ({
    platform: b.platform ?? "unknown",
    selfId: b.selfId ?? "",
    name: b.user?.name ?? "",
    status: b.isActive ? "online" : "offline",
  }));

  return {
    ok: true,
    uptimeMs: Date.now() - startedAtMs,
    summary: ctx.health?.formatSummary() ?? "Health service disabled.",
    health: ctx.health?.list() ?? [],
    channels,
    ...hostEngineStatus(ctx),
    botsCount: ctx.team?.listBots().length ?? 1,
    usage: ctx.lifeline.getUsageStats(),
    release: readReleaseProvenance(),
    tasksBridgeContractVersion: TASKS_BRIDGE_CONTRACT_VERSION,
  };
}

function includeAll(params: URLSearchParams) {
  const all = params.get("all");
  return all === "1" || all === "true";
}

function numberParam(raw: string | null) {
  return raw && /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : undefined;
}

export async function controlHistory(ctx: Context, params: URLSearchParams) {
  const bot = resolveControlBot(ctx, params.get("bot"));
  const targetKey = params.get("lifeline")?.trim() || `dm:${bot.id}`;
  const all = includeAll(params);
  const partNumber = numberParam(params.get("part"));
  const hist = await ctx.lifeline.getFullHistory(targetKey, {
    all,
    partNumber,
    limit: numberParam(params.get("limit")),
  });
  return { ok: true, botId: bot.id, botName: bot.name, all, requestedPart: partNumber ?? null, ...hist };
}

export function controlMemory(ctx: Context, params: URLSearchParams) {
  if (!ctx.megrezMemory) return null;
  const bot = resolveControlBot(ctx, params.get("bot"));
  const roomId = params.get("room")?.trim() || undefined;
  const scope = params.get("scope")?.trim().toLowerCase();
  const scopeFilter = scope === "team" || scope === "user" || scope === "bot" || scope === "room"
    ? scope
    : roomId ? "room" : undefined;
  const all = includeAll(params);
  const snap = ctx.megrezMemory.inspectMemory({
    botId: all || roomId || (scopeFilter && scopeFilter !== "bot") ? undefined : bot.id,
    roomId,
    scopeFilter,
    includeAll: all,
  });
  return {
    ok: true,
    botId: bot.id,
    botName: bot.name,
    roomId: roomId ?? null,
    scopeFilter: scopeFilter ?? null,
    includeAll: all,
    ...snap,
  };
}

export async function inspectGuard(ctx: Context, text: string) {
  if (!text) throw new Error("text is required");
  const guard = (ctx.root as unknown as { megrezInputGuard?: EmbeddingInputGuard }).megrezInputGuard;
  if (!guard) return null;
  const ep = guard.resolveEndpoint();
  const verdict = await guard.evaluate({
    text,
    recordForRepeat: false,
  });
  return {
    ok: true,
    enabled: guard.enabled,
    endpoint: ep
      ? {
          baseUrl: ep.baseUrl,
          model: ep.model,
          apiFormat: ep.apiFormat,
          dimensions: ep.dimensions,
        }
      : null,
    verdict,
  };
}
