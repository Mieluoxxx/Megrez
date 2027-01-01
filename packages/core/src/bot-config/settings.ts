import type { Context } from "cordis";
import type { MegrezBotConfig } from "../config.js";
import { formatProviderModel } from "../team.js";
import { listBotModels, modelDefaults, pickModel } from "./models.js";
import { canonicalModelSelection, parseReasoningEffort, VALID_REASONING_EFFORTS, type ModelSelection } from "./values.js";

export interface ConfigPatch {
  model?: ModelSelection | null;
  effort?: string | null;
}

async function effortLevels(ctx: Context, bot: MegrezBotConfig, model: ModelSelection) {
  if (bot.engine === "agy") {
    const catalog = ctx.agy?.sessionCatalog(ctx.lifeline.getLifeline(`dm:${bot.id}`)?.activeSessionId);
    const entry = catalog?.models.find((m) => m.id === model.model);
    const levels = entry?.reasoningEfforts ?? catalog?.efforts;
    if (!entry && !levels?.length) return VALID_REASONING_EFFORTS;
    return VALID_REASONING_EFFORTS.filter((level) => levels?.includes(level));
  }
  const support = await ctx.mizar.resolveModelEfforts(model.provider, model.model);
  return support.found ? support.validLevels : VALID_REASONING_EFFORTS;
}

export async function configureBot(
  ctx: Context,
  bot: MegrezBotConfig,
  patch: ConfigPatch,
) {
  const key = `dm:${bot.id}`;
  const defaults = await modelDefaults(ctx, bot);
  let selection = ctx.lifeline.getModelSelection(key) ?? null;
  if (patch.model !== undefined) {
    const canonical = canonicalModelSelection(patch.model ?? {});
    if (bot.engine === "agy") selection = canonical.model ? { provider: "agy", model: canonical.model } : null;
    else selection = canonical.provider || canonical.model ? canonical : null;
  }
  const effective = canonicalModelSelection({
    provider: bot.engine === "agy" ? "agy" : selection?.provider ?? defaults.provider,
    model: selection?.model ?? defaults.model,
  });
  const level = patch.effort?.trim().toLowerCase();
  const reset = patch.effort === null || level === "reset" || level === "default";
  const validLevels = patch.effort === undefined ? [] : await effortLevels(ctx, bot, effective);
  const label = formatProviderModel(effective.provider, effective.model);
  const effort = reset ? null : parseReasoningEffort(level);
  if (level && !reset && (!effort || !validLevels.includes(effort))) {
    if (!validLevels.length) throw new Error(`Model ${label} does not support reasoning effort levels.`);
    throw new Error(`Effort "${level}" is not supported by ${label}. Valid levels: ${validLevels.join(", ")}, or reset.`);
  }
  if (patch.model !== undefined) ctx.lifeline.setModelSelection(key, selection);
  if (reset || effort) ctx.lifeline.setReasoningEffort(key, effort);
  const override = ctx.lifeline.getReasoningEffort(key) ?? null;
  const defaultEffort = bot.reasoningEffort ?? (bot.engine === "agy"
    ? ctx.agy?.sessionCatalog(ctx.lifeline.getLifeline(key)?.activeSessionId).currentThoughtLevel
    : ctx.lifeline.defaultReasoningEffort) ?? null;
  return { defaults, effective, selection, defaultEffort, override, validLevels, reset, label };
}

export async function modelCommand(ctx: Context, bot: MegrezBotConfig, query: string) {
  const reset = /^(reset|default)$/i.test(query);
  const catalog = reset ? [] : await listBotModels(ctx, bot, true);
  const model = reset ? null : query ? pickModel(catalog, query) : undefined;
  const result = await configureBot(ctx, bot, { model });
  return { ...result, catalog, reset: model === null };
}

export async function effortCommand(ctx: Context, bot: MegrezBotConfig, level: string) {
  const result = await configureBot(ctx, bot, { effort: level });
  return {
    model: result.label,
    effort: result.override ?? result.defaultEffort ?? "default",
    override: result.override,
    defaultEffort: result.defaultEffort ?? "default",
    supportsReasoning: result.validLevels.length > 0,
    validLevels: result.validLevels,
    ...(result.reset ? { reset: true } : {}),
  };
}
