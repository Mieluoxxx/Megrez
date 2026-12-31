import type { Context } from "cordis";
import type { MegrezBotConfig } from "../config.js";
import type { ModelSelection } from "./values.js";
import { normalizeProviderModel } from "../team.js";

export function hostEngineStatus(ctx: Context) {
  const bot = ctx.team.getDefaultBot();
  const engine = bot.engine ?? "mizar";
  const ready = engine === "mizar" ? ctx.mizar?.client.ready : null;
  const { provider, model } = sessionModelStatus(ctx, `dm:${bot.id}`, bot, ready ?? null);
  return { engine, provider, model, protocol: ready?.protocolVersion ?? ctx.lifeline.engineProtocol(bot).protocol, mock: Boolean(ready?.mockMode) };
}

export async function listBotModels(ctx: Context, bot: MegrezBotConfig, refresh: boolean) {
  if (bot.engine !== "agy") return ctx.mizar.listModelCatalog({ refresh });
  const models = await ctx.agy?.listModels(bot.cwd ?? ctx.lifeline.workspaceRoot);
  return (models ?? []).map((m) => ({
    provider: "agy",
    model: m.id,
    name: m.name,
    contextWindow: ctx.agy?.defaultContextWindow ?? 1_048_576,
    reasoningEfforts: m.reasoningEfforts,
  }));
}

export function sessionModelStatus(
  ctx: Context,
  key: string,
  bot: MegrezBotConfig | undefined,
  info: { activeProvider?: string | null; activeModel?: string | null } | null,
) {
  const selection = ctx.lifeline.getModelSelection(key);
  const effort = ctx.lifeline.getReasoningEffort(key) ?? bot?.reasoningEffort;
  if (bot?.engine === "agy") {
    const catalog = ctx.agy?.sessionCatalog(ctx.lifeline.getLifeline(key)?.activeSessionId);
    return {
      provider: "agy",
      model: catalog?.currentModel ?? selection?.model ?? bot.model ?? "default",
      effort: catalog?.currentThoughtLevel ?? effort ?? "default",
    };
  }
  return {
    provider: selection?.provider ?? bot?.provider ?? ctx.mizar.defaultProvider ?? info?.activeProvider ?? "default",
    model: selection?.model ?? bot?.model ?? ctx.mizar.defaultModel ?? info?.activeModel ?? "default",
    effort: effort ?? ctx.lifeline.defaultReasoningEffort ?? "default",
  };
}

export async function modelDefaults(ctx: Context, bot: MegrezBotConfig) {
  if (bot.engine === "agy") {
    const sid = ctx.lifeline.getLifeline(`dm:${bot.id}`)?.activeSessionId;
    return { provider: "agy", model: bot.model ?? ctx.agy?.sessionCatalog(sid).currentModel ?? undefined };
  }
  const provider = bot.provider ?? ctx.mizar.defaultProvider;
  const model = bot.model ?? ctx.mizar.defaultModel;
  const info = !ctx.mizar.isRunning || (provider && model) ? null : await ctx.mizar.client.info().catch(() => null);
  return normalizeProviderModel(provider ?? info?.activeProvider, model ?? info?.activeModel);
}

export function pickModel(
  catalog: Awaited<ReturnType<typeof listBotModels>>,
  query: string,
): ModelSelection {
  const lower = query.toLowerCase();
  const numeric = /^\d+$/.test(query);
  const match = numeric
    ? catalog[Number(query) - 1]
    : catalog.find((m) =>
        `${m.provider}/${m.model}`.toLowerCase() === lower ||
        `${m.provider}:${m.model}`.toLowerCase() === lower,
      ) ??
      catalog.find((m) => m.model.toLowerCase() === lower) ??
      catalog.find((m) =>
        `${m.provider}/${m.model}`.toLowerCase().includes(lower) || m.name?.toLowerCase().includes(lower),
      );
  if (match) return { provider: match.provider, model: match.model };
  const split = query.search(/[:/]/);
  if (split > 0) {
    const provider = query.slice(0, split).trim();
    const model = query.slice(split + 1).trim();
    if (provider && model && (query[split] === ":" || catalog.some((m) => m.provider === provider))) {
      return { provider, model };
    }
  }
  throw new Error(`Model "${query}" not found. Run /model to list available models.`);
}
