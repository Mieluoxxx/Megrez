import { channelScope } from "./group-memory/store.js";
import type { Context } from "cordis";

import {
  parseDelegatedWorkContext,
  resolveVisibleMemoryTargets,
  type MemoryScope,
  type MemoryStore,
} from "./memory.js";
import type { MemoryIndexStore } from "./memory-index.js";
import {
  resolveUserMemoryTargetId,
  type ChiefAuthoritySnapshot,
  type MemoryService,
} from "./memory-service.js";

function optionalStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t || t === "null" || t === "undefined") return undefined;
  return t;
}

function normalizeTagsArg(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.map((x) => String(x ?? "").trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

export interface MemoryToolsHost {
  readonly ctx: Context;
  readonly service: MemoryService;
  readonly store: MemoryStore;
  readonly index: MemoryIndexStore;
  resolveAuthorizedScope(opts: {
    rawScope: unknown;
    mode: "read" | "write";
    targetBotRef?: unknown;
    tctx: {
      botId?: string;
      userId?: string;
      platform?: string;
      accountId?: string;
      isGroup?: boolean;
      roomId?: string;
      channelId?: string;
      isOwner?: boolean;
    };
  }): { ok: true; scope: MemoryScope; targetId?: string; remoteBotAddress?: string } | { ok: false; error: string };
}

export async function registerMemoryTools(
  host: MemoryToolsHost,
): Promise<void> {
  const resolveToolUserKey = (
    tctx: { userId?: string; platform?: string; isOwner?: boolean; accountId?: string },
    botId: string,
  ): string =>
    resolveUserMemoryTargetId(
      tctx.userId,
      tctx.platform,
      tctx.isOwner === true,
      tctx.accountId,
      host.ctx.team?.getBot(botId)?.uuid,
    );
  const requireBotId = (tctx: { botId?: string }): string | null => {
    const id = tctx.botId?.trim();
    return id ? id : null;
  };
  const needsChiefAuthority = (
    auth: { scope: MemoryScope; targetId?: string; remoteBotAddress?: string },
    actorId: string,
  ): boolean =>
    auth.scope === "global"
    || Boolean(auth.remoteBotAddress)
    || (auth.scope === "bot" && Boolean(auth.targetId) && auth.targetId !== actorId);
  const extractChiefAuthority = (
    tctx: { chiefAuthority?: { uuid?: unknown; epoch?: unknown } | null },
    required: boolean,
  ): { ok: true; value: ChiefAuthoritySnapshot | undefined } | { ok: false; error: string } => {
    const raw = tctx.chiefAuthority;
    if (raw === undefined || raw === null) {
      if (required) return { ok: false, error: "Missing chief authority snapshot." };
      return { ok: true, value: undefined };
    }
    const uuid = typeof raw.uuid === "string" ? raw.uuid.trim() : "";
    const epoch = typeof raw.epoch === "number" ? raw.epoch : Number.NaN;
    if (!uuid || !Number.isSafeInteger(epoch) || epoch <= 0) {
      return { ok: false, error: "Invalid chief authority snapshot." };
    }
    return { ok: true, value: { uuid, epoch } };
  };
  const rejectDelegatedWork = (
    tctx: { delegatedWorkId?: unknown; delegatedAttemptId?: unknown; lifelineKey?: unknown },
  ): string | null => {
    const work = parseDelegatedWorkContext(tctx);
    if (work.state === "none") return null;
    return work.state === "invalid"
      ? "Invalid delegated work context."
      : "Delegated work memory is isolated and read-only.";
  };
  await host.ctx.agentTools.registerTool<{
    content: string;
    scope?: string;
    target_bot?: string;
    topic?: string;
    tags?: string[];
    pin?: boolean;
    until?: string;
  }>(
    {
      name: "remember",
      description:
        "Save a durable fact, preference, decision, or lesson into Octopus Neural Memory (`global`, `bot`, or plugin `channel`). Only `chief` writes `global` or remote `target_bot` directly; other Bots should use `propose_memory` for `global`. Always include 2-4 bilingual `tags` for reliable BM25 recall. Never store secrets or tokens.",
      exposure: "direct",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      promptSnippet: "Save a durable fact to Octopus memory with synonym tags.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Concise single-line fact or preference to remember (<= 300 chars).",
          },
          scope: {
            type: "string",
            enum: ["global", "bot", "channel"],
            description:
              "'bot' (default in owner DM: this Bot's local memory), 'global' (shared cluster/owner memory on Control Plane, Chief-only direct write), or 'channel' (current channel or private DM).",
          },
          target_bot: {
            type: "string",
            description:
              "Optional Bot id or `bot@host` address when Chief writes into another Bot's local `bot` memory.",
          },
          topic: {
            type: "string",
            description: "Optional topic filename slug (e.g. 'deploy', 'preferences'). Omit for core MEMORY.md.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "2-4 short bilingual synonym keywords (e.g. ['cp-node', '中控机', 'control-plane']) to improve BM25 recall.",
          },
          pin: {
            type: "boolean",
            description: "Pin critical entry so automatic expiry/tidy will not retire it.",
          },
          until: {
            type: "string",
            description: "Optional expiry date (YYYY-MM-DD) for temporary facts.",
          },
        },
        required: ["content"],
      },
      execute: async (args, tctx) => {
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workError = rejectDelegatedWork(tctx);
        if (workError) return { text: workError, isError: true };
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) {
          return { text: auth.error, isError: true };
        }
        const chiefCheck = extractChiefAuthority(tctx, needsChiefAuthority(auth, actorId));
        if (!chiefCheck.ok) return { text: chiefCheck.error, isError: true };
        try {
          if (auth.scope === "channel" && auth.targetId && tctx.isGroup) {
            if (auth.targetId.startsWith("fed:")) return { text: "Propose project decisions in the room settings.", isError: true };
            const scope = channelScope(actorId, auth.targetId);
            const text = String(args.content ?? "").trim();
            if (!text || text.length > 400 || !host.index.groups.decisions.propose(scope, text, "bot:" + actorId)) {
              return { text: "No new proposal: duplicate, sensitive or invalid content.", isError: true };
            }
            return { text: "Group knowledge proposed, pending human confirmation." };
          }
          const res = await host.service.rememberEntry({
            scope: auth.scope,
            targetId: auth.targetId,
            remoteBotAddress: auth.remoteBotAddress,
            topic: optionalStr(args.topic),
            tags: normalizeTagsArg(args.tags),
            text: String(args.content ?? ""),
            source: tctx.platform ?? "chat",
            actor: actorId,
            pinned: Boolean(args.pin),
            until: optionalStr(args.until),
            chiefAuthority: chiefCheck.value,
          });
          return { text: res.message, isError: !res.ok };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    host.ctx,
  );

  await host.ctx.agentTools.registerTool<{
    content: string;
    action?: "add" | "replace" | "forget";
    match?: string;
    topic?: string;
    tags?: string[];
    reason?: string;
  }>(
    {
      name: "propose_memory",
      description:
        "Submit a proposal to add, update, or remove a global L1 memory entry on the Control Plane for Chief or Owner approval.",
      exposure: "direct",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      promptSnippet: "Propose a global memory update for Chief/Owner review.",
      parameters: {
        type: "object",
        properties: {
          content: {
            type: "string",
            description: "Concise single-line fact to propose (or text to forget).",
          },
          action: {
            type: "string",
            enum: ["add", "replace", "forget"],
            description: "Proposal action (default 'add').",
          },
          match: {
            type: "string",
            description: "Existing substring to match when action='replace' or 'forget'.",
          },
          topic: {
            type: "string",
            description: "Optional topic slug (e.g. 'owner', 'infra', 'deploy').",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "2-4 bilingual synonym keywords for recall.",
          },
          reason: {
            type: "string",
            description: "Short reason why this belongs in global memory.",
          },
        },
        required: ["content"],
      },
      execute: async (args, tctx) => {
        if (tctx.isGroup) {
          return { text: "Cannot propose global memory from inside a group chat.", isError: true };
        }
        if (tctx.isOwner !== true) {
          return { text: "Global memory proposals require the owner's private governance context.", isError: true };
        }
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workError = rejectDelegatedWork(tctx);
        if (workError) return { text: workError, isError: true };
        try {
          resolveToolUserKey(tctx, actorId);
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        const localHost = host.ctx.federation?.hostId ?? "local";
        const fromBot = `${actorId}@${localHost}`;
        const res = await host.service.proposeEntry({
          fromBot,
          targetScope: "global",
          action: args.action ?? "add",
          topic: optionalStr(args.topic),
          text: String(args.content ?? ""),
          matchText: optionalStr(args.match),
          tags: normalizeTagsArg(args.tags),
          reason: optionalStr(args.reason),
        });
        return { text: res.message, isError: !res.ok };
      },
    },
    host.ctx,
  );

  await host.ctx.agentTools.registerTool<{
    query?: string;
    scope?: string;
    target_bot?: string;
    topic?: string;
  }>(
    {
      name: "recall",
      description:
        "Search or list long-term memories across `global`, `bot` (or remote `bot@host` for Chief), and `channel` using BM25 + synonym tags.",
      exposure: "direct",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      promptSnippet: "Search or list long-term memories across global, bot, and channel scopes.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Optional search query (BM25 + Chinese bigram + synonym tags). Omit to list core entries.",
          },
          scope: {
            type: "string",
            enum: ["all", "global", "bot", "channel"],
            description: "Which scope to inspect (default 'all').",
          },
          target_bot: {
            type: "string",
            description: "Optional Bot id or `bot@host` (Chief-only) to inspect another Bot's local memory.",
          },
          topic: {
            type: "string",
            description: "Optional specific topic slug to read.",
          },
        },
      },
      execute: async (args, tctx) => {
        const isGroup = Boolean(tctx.isGroup);
        const query = optionalStr(args.query);
        const rawScope = args.scope === undefined ? "all" : String(args.scope).trim().toLowerCase();
        const targetBotRef = optionalStr(args.target_bot);
        const topic = optionalStr(args.topic);
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workContext = parseDelegatedWorkContext(tctx);
        if (workContext.state === "invalid") {
          return { text: "Invalid delegated work context.", isError: true };
        }

        if (workContext.state === "none" && targetBotRef) {
          const auth = host.resolveAuthorizedScope({
            rawScope: "bot",
            mode: "read",
            targetBotRef,
            tctx,
          });
          if (!auth.ok) return { text: auth.error, isError: true };
          const chiefCheck = extractChiefAuthority(tctx, needsChiefAuthority(auth, actorId));
          if (!chiefCheck.ok) return { text: chiefCheck.error, isError: true };
          if (auth.remoteBotAddress) {
            if (!host.ctx.federation) {
              return { text: "Federation unavailable for remote bot memory.", isError: true };
            }
            if (!host.ctx.federation.hasControlPlane()) {
              return { text: "Control Plane unavailable for remote bot memory.", isError: true };
            }
            try {
              const remote = await host.ctx.federation.proxyRemoteBotMemory(
                auth.remoteBotAddress,
                "inspect",
                {},
                chiefCheck.value,
              );
              if (remote.ok !== true) {
                return {
                  text: String(remote.reason ?? remote.error ?? "Remote bot memory inspection failed"),
                  isError: true,
                };
              }
              const mem = remote.memory as {
                resident?: Array<{ text: string; tags?: string[] }>;
                topics?: Array<{ topic: string; entries: Array<{ text: string; tags?: string[] }> }>;
              };
              const lines: string[] = [`Remote memory for ${auth.remoteBotAddress}:`];
              const qLower = query?.toLowerCase() ?? "";
              for (const e of mem?.resident ?? []) {
                if (!qLower || e.text.toLowerCase().includes(qLower) || (e.tags ?? []).some((tg) => tg.includes(qLower))) {
                  lines.push(`- [bot/core] ${e.text}`);
                }
              }
              for (const tp of mem?.topics ?? []) {
                if (topic && tp.topic !== topic) continue;
                for (const e of tp.entries ?? []) {
                  if (!qLower || e.text.toLowerCase().includes(qLower) || tp.topic.includes(qLower) || (e.tags ?? []).some((tg) => tg.includes(qLower))) {
                    lines.push(`- [bot/${tp.topic}] ${e.text}`);
                  }
                }
              }
              return lines.length > 1 ? lines.join("\n") : `No matching memories on ${auth.remoteBotAddress}.`;
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), isError: true };
            }
          }
          const localSnap = host.store.listScopeStructured("bot", auth.targetId);
          const all = [
            ...localSnap.resident.map((e) => ({ ...e, label: "bot/core" })),
            ...localSnap.topics.flatMap((tp) => tp.entries.map((e) => ({ ...e, label: `bot/${tp.topic}` }))),
          ];
          const qLower = query?.toLowerCase() ?? "";
          const filtered = all.filter(
            (e) =>
              (!topic || e.topic === topic)
              && (!qLower || e.text.toLowerCase().includes(qLower) || e.tags.some((tg) => tg.includes(qLower))),
          );
          if (filtered.length === 0) return `No matching memories for bot:${auth.targetId}.`;
          return filtered.map((e) => `- [${e.label}] ${e.text}`).join("\n");
        }

        let scopeFilter: MemoryScope | undefined;
        let resolvedUserId: string | undefined;
        if (workContext.state === "valid") {
          if (isGroup || targetBotRef) {
            return { text: "Delegated work memory is isolated to the current work.", isError: true };
          }
          if (rawScope !== "all" && rawScope !== "channel") {
            return { text: "Delegated work memory only allows isolated recall.", isError: true };
          }
          scopeFilter = rawScope === "channel" ? "channel" : undefined;
          resolvedUserId = workContext.workKey;
        } else {
          if (rawScope !== "all") {
            const auth = host.resolveAuthorizedScope({ rawScope, mode: "read", tctx });
            if (!auth.ok) return { text: auth.error, isError: true };
            scopeFilter = auth.scope;
          }
          if (!isGroup) {
            try {
              resolvedUserId = resolveToolUserKey(tctx, actorId);
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), isError: true };
            }
          }
        }
        if (query) {
          const hits = host.index.searchBm25({
            query,
            botId: actorId,
            userId: resolvedUserId,
            roomId: tctx.roomId ?? tctx.channelId,
            isGroup,
            scope: scopeFilter,
            topic,
            limit: 12,
            minScore: 0.15,
          });
          if (hits.length === 0) return "No matching memories found.";
          return hits
            .map((h) => {
              const tag = h.targetId && h.scope !== "global" ? h.scope + ":" + h.targetId : h.scope;
              return "- [" + tag + (h.topic ? "/" + h.topic : "") + "] " + h.text;
            })
            .join("\n");
        }
        const out: string[] = [];
        const targets = resolveVisibleMemoryTargets({
          botId: actorId,
          userId: resolvedUserId,
          roomId: tctx.roomId ?? tctx.channelId,
          isGroup,
        }).filter((target) => !scopeFilter || target.scope === scopeFilter);
        for (const target of targets) {
          const data = host.store.listScopeStructured(target.scope, target.targetId);
          const label = target.targetId && target.scope !== "global" ? target.scope + ":" + target.targetId : target.scope;
          for (const e of data.resident) {
            if (!topic) out.push("- [" + label + "] " + e.text);
          }
          for (const tp of data.topics) {
            if (topic && tp.topic !== topic) continue;
            for (const e of tp.entries) out.push("- [" + label + "/" + tp.topic + "] " + e.text);
          }
        }
        return out.length > 0 ? out.join("\n") : "No memories stored yet.";
      },
    },
    host.ctx,
  );

  await host.ctx.agentTools.registerTool<{
    match: string;
    replacement: string;
    scope?: string;
    target_bot?: string;
    topic?: string;
    tags?: string[];
  }>(
    {
      name: "replace_memory",
      description:
        "Revise an existing memory entry in place when a fact or preference changes. For `global` memory, only `chief` can replace directly; other Bots should use `propose_memory(action='replace', ...)`.",
      exposure: "direct",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      promptSnippet: "Revise an outdated memory entry in place.",
      parameters: {
        type: "object",
        properties: {
          match: { type: "string", description: "Substring or ID identifying the old entry." },
          replacement: { type: "string", description: "New concise single-line text (<= 300 chars)." },
          scope: {
            type: "string",
            enum: ["global", "bot", "channel"],
          },
          target_bot: { type: "string" },
          topic: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["match", "replacement"],
      },
      execute: async (args, tctx) => {
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workError = rejectDelegatedWork(tctx);
        if (workError) return { text: workError, isError: true };
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) return { text: auth.error, isError: true };
        const chiefCheck = extractChiefAuthority(tctx, needsChiefAuthority(auth, actorId));
        if (!chiefCheck.ok) return { text: chiefCheck.error, isError: true };
        if (auth.scope === "channel" && tctx.isGroup) return { text: "Group corrections require human review.", isError: true };
        const globalScope = auth.scope === "global" ? "global" : null;
        if (globalScope) {
          if (!host.ctx.federation?.hasControlPlane()) {
            return { text: "Global memory is owned by the Control Plane and unavailable offline.", isError: true };
          }
          try {
            const res = await host.ctx.federation.mutateControlPlaneMemory(
              {
                action: "replace",
                scope: globalScope,
                match: String(args.match ?? ""),
                text: String(args.replacement ?? ""),
                topic: optionalStr(args.topic),
                tags: normalizeTagsArg(args.tags),
                actor: actorId,
              },
              chiefCheck.value,
            );
            return {
              text: res.ok ? `Replaced global memory (rev=${res.rev}).` : (res.reason || "No matching entry"),
              isError: !res.ok,
            };
          } catch (err) {
            return { text: err instanceof Error ? err.message : String(err), isError: true };
          }
        }
        const del = await host.service.forgetEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          match: String(args.match ?? ""),
          topic: optionalStr(args.topic),
          actor: actorId,
          chiefAuthority: chiefCheck.value,
        });
        const add = await host.service.rememberEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          text: String(args.replacement ?? ""),
          topic: optionalStr(args.topic),
          tags: normalizeTagsArg(args.tags),
          source: "replace",
          actor: actorId,
          chiefAuthority: chiefCheck.value,
        });
        return {
          text: add.ok
            ? `${del.removed > 0 ? "Replaced" : "Saved"} memory (${add.message}).`
            : add.message,
          isError: !add.ok,
        };
      },
    },
    host.ctx,
  );

  await host.ctx.agentTools.registerTool<{
    query: string;
    scope?: string;
    target_bot?: string;
    topic?: string;
  }>(
    {
      name: "forget",
      description:
        "Remove obsolete or invalidated memory entries matching a query or ID. For `global` memory, only `chief` can delete directly.",
      exposure: "direct",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
      promptSnippet: "Remove obsolete memory entries.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Substring or ID to forget." },
          scope: {
            type: "string",
            enum: ["global", "bot", "channel"],
          },
          target_bot: { type: "string" },
          topic: { type: "string" },
        },
        required: ["query"],
      },
      execute: async (args, tctx) => {
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workError = rejectDelegatedWork(tctx);
        if (workError) return { text: workError, isError: true };
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) return { text: auth.error, isError: true };
        const chiefCheck = extractChiefAuthority(tctx, needsChiefAuthority(auth, actorId));
        if (!chiefCheck.ok) return { text: chiefCheck.error, isError: true };
        if (auth.scope === "channel" && tctx.isGroup) return { text: "Retire group knowledge in group settings.", isError: true };
        const res = await host.service.forgetEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          match: String(args.query ?? ""),
          topic: optionalStr(args.topic),
          actor: actorId,
          chiefAuthority: chiefCheck.value,
        });
        return {
          text: res.ok ? `Removed ${res.removed} memory entry(s).` : (res.reason || "No matching memory found."),
          isError: !res.ok,
        };
      },
    },
    host.ctx,
  );

  await host.ctx.agentTools.registerTool<{
    action: "list" | "approve" | "reject";
    id?: string;
    reason?: string;
  }>(
    {
      name: "review_proposals",
      description:
        "Chief-only tool to list, approve, or reject pending `global` memory proposals submitted by Bots or background review in the owner's private context.",
      exposure: "direct",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      promptSnippet: "List, approve, or reject pending global memory proposals (Chief-only).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "approve", "reject"],
          },
          id: {
            type: "string",
            description: "Proposal ID (required for approve/reject).",
          },
          reason: {
            type: "string",
            description: "Optional rejection reason.",
          },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        if (tctx.isGroup) {
          return { text: "Global memory proposals cannot be accessed from a group chat.", isError: true };
        }
        if (tctx.isOwner !== true) {
          return { text: "Global memory proposals require the owner's private governance context.", isError: true };
        }
        const actorId = requireBotId(tctx);
        if (!actorId) return { text: "Missing trusted bot identity context.", isError: true };
        const workError = rejectDelegatedWork(tctx);
        if (workError) return { text: workError, isError: true };
        try {
          resolveToolUserKey(tctx, actorId);
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        if (!host.service.isChiefBot(actorId)) {
          return { text: "Only chief may review global memory proposals.", isError: true };
        }
        const chiefCheck = extractChiefAuthority(tctx, true);
        if (!chiefCheck.ok) return { text: chiefCheck.error, isError: true };
        const federation = host.ctx.federation;
        if (!federation?.hasControlPlane()) {
          return { text: "Control Plane unavailable; global memory proposals require the Control Plane.", isError: true };
        }
        let synced: { rev: number } | null;
        try {
          synced = await federation.syncMemoryFromControlPlane();
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        if (!synced) {
          return { text: "Control Plane unreachable; cannot access global memory proposals.", isError: true };
        }
        if (args.action === "list") {
          const props = host.service.getPendingProposals();
          if (props.length === 0) return "No pending memory proposals.";
          return props
            .map(
              (p) =>
                `- [${p.id}] ${p.fromBot} -> ${p.targetScope}${p.topic ? `/${p.topic}` : ""} (${p.action}): ${p.text}${p.tags.length ? ` [tags: ${p.tags.join(", ")}]` : ""}${p.reason ? ` — ${p.reason}` : ""}`,
            )
            .join("\n");
        }
        const id = optionalStr(args.id);
        if (!id) return { text: "Proposal id is required.", isError: true };
        try {
          const res = await host.service.reviewProposal(
            id,
            args.action,
            `${actorId}@${host.ctx.federation?.hostId ?? "local"}`,
            optionalStr(args.reason),
            chiefCheck.value,
          );
          return {
            text: res.ok ? `Proposal ${id} ${args.action}d.` : (res.reason || "Failed"),
            isError: !res.ok,
          };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    host.ctx,
  );
}
