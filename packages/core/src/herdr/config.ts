import type { Context } from "cordis";
import type { MegrezBotConfig } from "../config.js";
import { listBotModels } from "../bot-config/models.js";
import { configureBot, type ConfigPatch } from "../bot-config/settings.js";

export async function listCapabilities(ctx: Context, bot: MegrezBotConfig) {
  const catalog = await listBotModels(ctx, bot, false).catch(() => []);
  const providers = new Map<string, { id: string; name: string; models: Array<Record<string, unknown>> }>();
  const models = catalog.map((m) => {
    const id = m.provider || "default";
    const efforts = m.reasoningEfforts ?? [];
    const entry = {
      id: m.model,
      provider: id,
      name: m.name || m.model,
      contextWindow: m.contextWindow,
      context_window: m.contextWindow,
      reasoningEfforts: efforts,
      reasoning_efforts: efforts,
      supportsReasoning: efforts.length > 0,
    };
    let provider = providers.get(id);
    if (!provider) {
      provider = { id, name: bot.engine === "agy" ? "Antigravity" : id, models: [] };
      providers.set(id, provider);
    }
    provider.models.push(entry);
    return entry;
  });
  return {
    engine_capabilities: ctx.lifeline.engineCapabilities(`dm:${bot.id}`, bot),
    providers: [...providers.values()],
    models,
    codemode: bot.engine === "agy" ? null : ctx.mizar.codemodeConfig,
    skills: [],
    plugins: { plugins: [] },
    mcp_statuses: [],
  };
}

export async function sessionConfig(ctx: Context, bot: MegrezBotConfig, key: string, patch: ConfigPatch = {}) {
  const result = await configureBot(ctx, bot, patch);
  const pressure = await ctx.lifeline.getContextPressure(key, result.effective, bot.id).catch(() => null);
  return {
    config: {
      provider: result.effective.provider ?? null,
      model: result.effective.model ?? null,
      reasoning_effort: result.override ?? result.defaultEffort,
      approval_mode: "auto",
    },
    context: {
      used_tokens: pressure?.estimatedTokens ?? 0,
      max_tokens: pressure?.contextWindow ?? null,
    },
  };
}

export async function dispatchConfigRpc(
  ctx: Context,
  bot: MegrezBotConfig,
  method: "session.config" | "config.set_model" | "config.set_reasoning_effort",
  params: Record<string, unknown>,
) {
  const patch: ConfigPatch = {};
  if (method !== "config.set_reasoning_effort" && ("provider" in params || "model" in params)) {
    const { provider, model } = params;
    if ((provider != null && typeof provider !== "string") || (model != null && typeof model !== "string")) {
      throw new Error("Invalid provider or model");
    }
    patch.model = { provider: provider ?? undefined, model: model ?? undefined };
  }
  if (method !== "config.set_model" && ("reasoning_effort" in params || "effort" in params)) {
    const level = "reasoning_effort" in params ? params.reasoning_effort : params.effort;
    if (level !== null && typeof level !== "string" && level !== 0) throw new Error("Invalid reasoning effort");
    patch.effort = level === null ? null : String(level);
  }
  if (method === "session.config") {
    const snapshot = await sessionConfig(ctx, bot, `dm:${bot.id}`, patch);
    return { event: snapshot, response: { ok: true, ...snapshot } };
  }
  if (patch.model === undefined && patch.effort === undefined) throw new Error("Missing configuration value");
  const result = await configureBot(ctx, bot, patch);
  const config = method === "config.set_model"
    ? { provider: result.selection?.provider ?? null, model: result.selection?.model ?? null }
    : { reasoning_effort: result.override };
  return { event: { config }, response: { ok: true, ...config } };
}
