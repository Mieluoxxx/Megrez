import path from "node:path";
import type { Context } from "cordis";
import { executeAgyTurn } from "../lifeline/agy-turn.js";
import { botProfile } from "../lifeline/prompts.js";
import { allowedDomains } from "../lifeline/tool-access.js";
import { clearBotBundleCache } from "../bot-bundle.js";
import { canonicalModelSelection } from "../bot-config/values.js";
import { expandHomePath, isChannelAssistantProfile } from "../config.js";
import type { AgentEngine } from "./engine.js";
import type { AgyTurnRestrictions } from "../agy.js";

function buildRestrictions(
  setup: Parameters<NonNullable<AgentEngine["open"]>>[0],
  readOnly: boolean,
  scope = setup.discovery,
): AgyTurnRestrictions {
  const cwd = path.resolve(expandHomePath(setup.cwd));
  const allowedRoots = Array.from(new Set([
    cwd,
    ...(setup.bot.extraDirs ?? []).map((dir) => path.resolve(expandHomePath(dir))),
    path.resolve(expandHomePath(setup.bundle().skillsDir)),
  ]));
  const trustee = scope.delegationRole !== undefined;
  const assistant = isChannelAssistantProfile(scope.botProfile);
  return {
    hostToolsAllowed: allowedDomains(scope).host || (trustee && !assistant),
    readOnly: readOnly || trustee,
    restrictToWorkspace: setup.bot.restrictToWorkspace !== false || trustee,
    allowedRoots,
    cwd,
  };
}

export function agyEngine(ctx: Context): AgentEngine {
  return {
    id: "agy",
    protocol: () => ({ name: "agy-acp", version: "1", bridge: ctx.agy?.agentVersion ?? "agy acp" }),
    onPressure: (listener) => ctx.agy.onUsageUpdate((sid, info) => listener(sid, info.usedTokens, info.contextWindow)),
    restart: () => ctx.agy.restart(),
    available: () => Boolean(ctx.agy),
    async listTools(scope) {
      return ctx.agentTools.visible(scope).map(({ name, description }) => ({ name, description, exposure: "Megrez MCP" }));
    },
    capabilities: (sid) => ({
      steer: Boolean(ctx.agy?.supportsSteer?.(sid)),
      steerImages: Boolean(ctx.agy?.supportsSteer?.(sid, true)),
      resumeTurn: false,
      nativeInbox: false,
      compact: Boolean(sid && ctx.agy?.supportsCompact?.(sid)),
      dynamicPrompt: false,
      nativeHandoff: false,
      idleUnload: false,
      stewardSwitch: false,
      toolDiscovery: false,
      hostLlm: false,
      externalMcp: Boolean(ctx.agy?.supportsHttpMcp?.()),
    }),
    async open(setup, { existing, handoff }) {
      const { bot, cwd, discovery, userId, roomId, isGroup } = setup;
      clearBotBundleCache(bot.id);
      const bundle = setup.bundle();
      const tools = ctx.agentTools.visible(discovery).map((tool) => tool.name);
      const profile = [
        botProfile(bot, ctx.federation?.hostId ?? "local", bundle.tier, cwd, setup.extraPromptSection),
        tools.length ? "MCP server megrez: " + tools.join(", ") : "",
      ].filter(Boolean).join("\n\n");
      const promptPrefix = [
        ...ctx.agentPrompts.list("agy").map((section) => section.content),
        bundle.hookText,
        bundle.skillsIndexText,
        profile,
      ].filter(Boolean).join("\n\n");
      const baseRestrictions = buildRestrictions(setup, setup.discovery.verifyMode === true);
      if (existing && ctx.agy.isSessionLoaded(existing, promptPrefix, baseRestrictions)) return existing;
      const snapshot = ctx.megrezMemory?.prepareFrozenSnapshot({
        botId: bot.id, isGroup, userId: !isGroup ? userId : undefined,
        roomId: isGroup ? roomId : undefined,
      });
      const systemPrompt = [promptPrefix, snapshot?.content].filter(Boolean).join("\n\n");
      const options = { cwd, profile: promptPrefix, systemPrompt, discovery, restrictions: baseRestrictions, handoff: handoff?.() };
      let sid = existing;
      if (sid) await ctx.agy.ensureSessionLoaded({ ...options, sessionId: sid });
      else sid = (await ctx.agy.createSession(options)).sessionId;
      if (snapshot) ctx.megrezMemory.bindFrozenSnapshot(sid, snapshot);
      return sid;
    },
    async release(sessionId) {
      ctx.agy.releaseSession(sessionId);
    },
    async resolveModel({ provider, model }, reasoningEffort) {
      const canonical = canonicalModelSelection({ provider, model });
      return { model: canonical.model, reasoningEffort };
    },
    async execute(turn, setup) {
      const meta = ctx.sessionContext.get("agy", turn.sessionId);
      if (meta) {
        ctx.sessionContext.set("agy", turn.sessionId, {
          ...meta,
          ...turn.toolScope,
          disabledTools: turn.toolScope.disabledTools,
          platform: meta.platform,
          channelId: meta.channelId,
          userId: meta.userId,
          botId: meta.botId,
          lifelineKey: meta.lifelineKey,
          roomId: meta.roomId,
        });
      }
      const turnRestrictions = buildRestrictions(
        setup,
        Boolean(turn.req.verifyMode || turn.req.triggerSource === "verify"),
        turn.toolScope,
      );
      await ctx.agy.applyTurnRestrictions(turn.sessionId, turnRestrictions);
      ctx.agy.setSessionRestrictions(turn.sessionId, turnRestrictions);
      try {
        return await executeAgyTurn(ctx, turn, setup.cwd);
      } finally {
        ctx.agy.setSessionRestrictions(turn.sessionId, undefined);
      }
    },
    async history(sessionId, cwd, limit) {
      return ctx.agy?.getSessionHistory({ sessionId, cwd, limit, loadedOnly: true }) ?? null;
    },
    async pressure(sessionId) {
      const usage = ctx.agy?.getContextPressure(sessionId);
      return usage ? { ...usage, ratio: usage.estimatedTokens / usage.contextWindow } : null;
    },
    async steer(sessionId, input, metadata, images) {
      if (!ctx.agy?.isSessionActive(sessionId)) return { accepted: false, reason: "idle" };
      try {
        const outcome: unknown = await ctx.agy.steerTurn(sessionId, input, images, metadata);
        if (outcome === "accepted") return { accepted: true };
        if (outcome === "rejected") return { accepted: false, reason: "rejected" };
        return { accepted: false, reason: "injection_failed" };
      } catch {
        return { accepted: false, reason: "injection_failed" };
      }
    },
    async cancel(sessionId) {
      return ctx.agy?.isSessionActive(sessionId) ? ctx.agy.cancelTurn(sessionId) : false;
    },
    async compact(sessionId, cwd, _model, _checkpoint, focus) {
      if (focus?.trim()) return "Antigravity /compact does not support a focus argument.";
      return ctx.agy.compactSession(sessionId, cwd);
    },
  };
}
