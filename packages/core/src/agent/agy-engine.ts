import type { Context } from "cordis";
import { executeAgyTurn } from "../lifeline/agy-turn.js";
import { botProfile } from "../lifeline/prompts.js";
import type { AgentEngine } from "./engine.js";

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
    }),
    async open(setup, { existing, handoff }) {
      const { bot, cwd, discovery, userId, roomId, isGroup } = setup;
      const bundle = setup.bundle();
      const tools = ctx.agentTools.visible(discovery).map((tool) => tool.name);
      const profile = [
        botProfile(bot, ctx.federation?.hostId ?? "local", bundle.tier, cwd, setup.extraPromptSection),
        tools.length ? "MCP server megrez: " + tools.join(", ") : "",
      ].filter(Boolean).join("\n\n");
      if (existing && ctx.agy.isSessionLoaded(existing, profile)) return existing;
      const snapshot = ctx.megrezMemory?.prepareFrozenSnapshot({
        botId: bot.id, isGroup, userId: !isGroup && !bot.private ? userId : undefined,
        roomId: isGroup ? roomId : undefined,
      });
      const systemPrompt = [
        ...ctx.agentPrompts.list("agy").map((section) => section.content),
        bundle.hookText,
        bundle.skillsIndexText,
        profile,
        snapshot?.content,
      ].filter(Boolean).join("\n\n");
      const options = { cwd, profile, systemPrompt, discovery, handoff: handoff?.() };
      let sid = existing;
      if (sid) await ctx.agy.ensureSessionLoaded({ ...options, sessionId: sid });
      else sid = (await ctx.agy.createSession(options)).sessionId;
      if (snapshot) ctx.megrezMemory.bindFrozenSnapshot(sid, snapshot);
      return sid;
    },
    async release(sessionId) {
      ctx.agy.releaseSession(sessionId);
    },
    async resolveModel({ model }, reasoningEffort) {
      return { model, reasoningEffort };
    },
    execute: (turn, setup) => executeAgyTurn(ctx, turn, setup.cwd),
    async history(sessionId, cwd, limit) {
      return ctx.agy?.getSessionHistory({ sessionId, cwd, limit, loadedOnly: true }) ?? null;
    },
    async pressure(sessionId) {
      const usage = ctx.agy?.getContextPressure(sessionId);
      return usage ? { ...usage, ratio: usage.estimatedTokens / usage.contextWindow } : null;
    },
    async steer(sessionId, input, metadata, images) {
      if (!ctx.agy?.isSessionActive(sessionId)) return { accepted: false, reason: "idle" };
      const accepted = await ctx.agy.steerTurn(sessionId, input, images, metadata);
      return accepted ? { accepted } : { accepted, reason: "rejected" };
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
