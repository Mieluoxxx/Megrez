import type { Context } from "cordis";
import type { ImageAttachment, SessionReadSegmentResponse } from "@mizar/sdk";
import type { LifelineServiceConfig } from "../lifeline.js";
import { executeMizarTurn } from "../lifeline/mizar-turn.js";
import { SessionPrompts } from "../lifeline/prompts.js";
import { clampReasoningEffort } from "../mizar.js";
import { subscribeMizar } from "./mizar-events.js";
import { decideStewardAction, formatNativeSegmentNote } from "../steward.js";
import { canonicalModelSelection } from "../bot-config/values.js";
import { clearBotBundleCache } from "../bot-bundle.js";
import type { AgentEngine } from "./engine.js";
import { authorizedToolNameSet } from "./tool-registry.js";

const SECRET_ENV_KEY_RE =
  /(?:^|_)(?:TOKEN|API_KEY|SECRET|PASSWORD|ACCESS_KEY|PRIVATE_KEY)$/i;
function collectSecretEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 8) continue;
    if (SECRET_ENV_KEY_RE.test(k)) {
      out[k] = v;
    }
  }
  return out;
}

export function mizarEngine(ctx: Context, config: LifelineServiceConfig): AgentEngine {
  const configured = new Map<string, string>();
  const prompts = new SessionPrompts();
  const inputs = new Map<string, Array<{ input: string; images?: ImageAttachment[] }>>();
  return {
    id: "mizar",
    protocol() {
      const ready = ctx.mizar?.client.ready;
      return { name: "megrez-lifeline", version: ready?.protocolVersion ?? "2.0", bridge: ready?.bridgeVersion ?? "megrez" };
    },
    subscribe: (events) => subscribeMizar(ctx, events),
    async shouldSwitch(opts) {
      return (await decideStewardAction(ctx.mizar.client, opts)).action === "switch";
    },
    available: () => Boolean(ctx.mizar),
    async listTools(scope) {
      await ctx.mizar.ensureStarted();
      const tools = (await ctx.mizar.client.listTools()).tools;
      if (!scope || (!scope.delegationRole && scope.verifyMode !== true)) return tools;
      const allowed = authorizedToolNameSet(scope, ctx.agentTools.definitions());
      return tools.filter((tool) => allowed.has(tool.name));
    },
    async mcpStatus() {
      await ctx.mizar.ensureStarted();
      return ctx.mizar.mcp.status();
    },
    capabilities: () => ({
      steer: typeof ctx.mizar?.client.steerTurn === "function",
      steerImages: typeof ctx.mizar?.client.steerTurn === "function",
      resumeTurn: true,
      nativeInbox: true,
      compact: true,
      dynamicPrompt: true,
      nativeHandoff: true,
      idleUnload: true,
      stewardSwitch: true,
      toolDiscovery: true,
      hostLlm: true,
      externalMcp: true,
    }),
    resetMemory: (sid) => prompts.resetMemory(sid),
    async open({ bot, lifelineKey, cwd, bundle, discovery }, { part, existing, handoff }) {
      if (ctx.mizar.isRunning === false) await ctx.mizar.ensureStarted();
      clearBotBundleCache(bot.id);
      const extraDirs = [...new Set([...(bot.extraDirs ?? []), bundle().skillsDir].filter(Boolean))];
      const confined = Boolean(discovery.delegationRole) || discovery.verifyMode === true;
      const options = { cwd, restrictToWorkspace: bot.restrictToWorkspace !== false || confined, extraDirs };
      const secretEnv = collectSecretEnv();
      const keys = Object.keys(secretEnv).sort();
      const signature = JSON.stringify([options, keys]);
      const settings = keys.length ? { ...options, secretEnv } : options;
      const sessionId = existing ?? (await ctx.mizar.client.createSession({
        ...settings, title: `${bot.name} (${lifelineKey}) · Part ${part}`,
      })).sessionId;
      if (existing && configured.get(existing) !== signature) {
        await ctx.mizar.client.configureSession({ sessionId, ...settings });
      }
      configured.set(sessionId, signature);
      const note = !existing && handoff?.();
      if (note) await ctx.mizar.client.appendNotice({ sessionId, source: "handoff", text: note });
      return sessionId;
    },
    async release(sessionId) {
      configured.delete(sessionId);
      prompts.clear(sessionId);
      ctx.mizar.clearSessionToolState(sessionId);
      await ctx.mizar.client.unloadSession(sessionId);
    },
    async resolveModel(selection, effort) {
      const normalized = canonicalModelSelection({
        provider: selection.provider ?? config.defaultProvider,
        model: selection.model ?? config.defaultModel,
      });
      const requested = effort ?? config.defaultReasoningEffort;
      if (!requested) return normalized;
      const support = await ctx.mizar.resolveModelEfforts(normalized.provider, normalized.model);
      return { ...normalized, reasoningEffort: clampReasoningEffort(requested, support) };
    },
    async execute(turn, setup) {
      const { sessionId, req } = turn;
      const pending: Array<{ input: string; images?: ImageAttachment[] }> = [];
      inputs.set(sessionId, pending);
      const sink = req.sink;
      let scopedTurn = turn;
      if (turn.toolScope.delegationRole || turn.toolScope.verifyMode === true) {
        const listed = (await ctx.mizar.client.listTools()).tools;
        const allowed = authorizedToolNameSet(turn.toolScope, ctx.agentTools.definitions());
        const disabled = new Set(turn.toolScope.disabledTools);
        for (const tool of listed) {
          if (!allowed.has(tool.name)) disabled.add(tool.name);
        }
        scopedTurn = { ...turn, toolScope: { ...turn.toolScope, disabledTools: disabled } };
      }
      const effective = { ...scopedTurn, req: { ...req, sink: {
        ...sink,
        onSteerApplied(ev) {
          const index = pending.findIndex((item) => item.input === ev.text);
          const images = index < 0 ? undefined : pending.splice(index, 1)[0]?.images;
          sink?.onSteerApplied?.({ ...ev, images });
        },
      } } } satisfies typeof turn;
      try {
        return await executeMizarTurn(ctx, effective, () => prompts.sync(ctx, effective, setup.bundle(), setup.cwd));
      } finally {
        inputs.delete(sessionId);
      }
    },
    async history(sessionId, _cwd, limit) {
      if (!ctx.mizar.isRunning) return null;
      const { messages = [], lastSeq } = await ctx.mizar.client.getSessionHistory({ sessionId, limit });
      return { messages, lastSeq };
    },
    async pressure(sessionId, selection) {
      if (!ctx.mizar?.isRunning) return null;
      return ctx.mizar.client.getContextPressure({
        sessionId, provider: selection?.provider ?? config.defaultProvider, model: selection?.model ?? config.defaultModel,
      });
    },
    async steer(sessionId, input, metadata, images) {
      const pending = inputs.get(sessionId);
      const item = { input, images };
      pending?.push(item);
      let rejected = false;
      try {
        const res = await ctx.mizar.client.steerTurn({ sessionId, input, metadata, ...(images?.length ? { images } : {}) });
        if (res.accepted === true) {
          return { accepted: true, ...(res.messageId ? { messageId: res.messageId } : {}) };
        }
        if (res.accepted === false) {
          rejected = true;
          return { accepted: false, reason: "rejected" };
        }
        return { accepted: false, reason: "injection_failed" };
      } catch {
        return { accepted: false, reason: "injection_failed" };
      } finally {
        if (rejected && pending) {
          const index = pending.indexOf(item);
          if (index >= 0) pending.splice(index, 1);
        }
      }
    },
    async cancel(sessionId) {
      return Boolean((await ctx.mizar.client.cancelTurn(sessionId)).cancelled);
    },
    inbox: {
      async followup(sessionId, input, platform) {
        const res = await ctx.mizar.client.followupTurn({ sessionId, input, metadata: { platform } });
        return { accepted: Boolean(res.accepted), ...(res.messageId ? { messageId: res.messageId } : {}) };
      },
      remove: (sid, messageId) => ctx.mizar.client.removeInboxMessage(sid, messageId),
    },
    async compact(sessionId, _cwd, model, checkpoint, focus) {
      const report = await ctx.mizar.client.compactSession({ sessionId, ...model, focus: focus || undefined });
      return `Compaction ${report.outcome} (${report.trigger}, checkpoint #${checkpoint()}): ${report.tokensBefore} -> ${report.tokensAfter} tokens`;
    },
    async seal(sessionId, partNumber, model, overflow) {
      const client = ctx.mizar.client;
      const report = overflow ? null : await client.compactSession({ sessionId, ...model }).catch(() => null);
      let detail: SessionReadSegmentResponse | undefined;
      try {
        const latest = (await client.listSessionSegments({ sessionId })).segments.at(-1);
        if (latest) detail = await client.readSessionSegment({ sessionId, segmentId: latest.id, detail: "default" });
      } catch {
        detail = undefined;
      }
      const sealed = report?.outcome === "sealed" ? report : null;
      if (!sealed && !detail) return;
      return formatNativeSegmentNote({
        partNumber,
        meta: detail?.meta,
        title: detail?.meta?.title ?? sealed?.title,
        digest: detail?.digest,
        content: detail?.content ?? sealed?.summaryPreview,
      });
    },
  };
}
