import { channelScope } from "./group-memory/store.js";
import type { Context } from "cordis";

import type { MemoryScope, MemoryStore } from "./memory.js";
import type { MemoryIndexStore } from "./memory-index.js";
import type { MemoryService } from "./memory-service.js";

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
            enum: ["chat", "global", "bot", "channel"],
            description:
              "'bot' (default in DM: this Bot's local memory), 'global' (shared cluster/owner memory on Control Plane, Chief-only direct write), or 'channel' (current group chat).",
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
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) {
          return { text: auth.error, isError: true };
        }
        try {
          if (auth.scope === "room" && auth.targetId) {
            if (auth.targetId.startsWith("fed:")) return { text: "Propose project decisions in the room settings.", isError: true };
            const scope = channelScope(tctx.botId || "chief", auth.targetId);
            const text = String(args.content ?? "").trim();
            if (!text || text.length > 400 || !host.index.groups.decisions.propose(scope, text, "bot:" + tctx.botId)) {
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
            actor: tctx.botId ?? "bot",
            pinned: Boolean(args.pin),
            until: optionalStr(args.until),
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
        const localHost = host.ctx.federation?.hostId ?? "local";
        const fromBot = `${tctx.botId || "bot"}@${localHost}`;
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
        "Search or list Octopus long-term memories across `owner`, `fleet`, `bot` (or remote `bot@host` for Chief), and `channel` using BM25 + synonym tags.",
      exposure: "direct",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      promptSnippet: "Search or list long-term memories across owner, fleet, and bot scopes.",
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
        const rawScope = optionalStr(args.scope)?.toLowerCase() ?? "all";
        const targetBotRef = optionalStr(args.target_bot);
        const topic = optionalStr(args.topic);
        const actorId = tctx.botId || "chief";

        if (targetBotRef) {
          const auth = host.resolveAuthorizedScope({
            rawScope: "bot",
            mode: "read",
            targetBotRef,
            tctx,
          });
          if (!auth.ok) return { text: auth.error, isError: true };
          if (auth.remoteBotAddress && host.ctx.federation) {
            try {
              const remote = await host.ctx.federation.proxyRemoteBotMemory(auth.remoteBotAddress, "inspect");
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
        if (rawScope !== "all") {
          const auth = host.resolveAuthorizedScope({ rawScope, mode: "read", tctx });
          if (!auth.ok) return { text: auth.error, isError: true };
          scopeFilter = auth.scope;
        }

        if (query) {
          const hits = host.index.searchBm25({
            query,
            botId: actorId,
            userId: isGroup ? undefined : "owner",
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
              const sLabel = h.scope === "team" || h.scope === "user" ? "global" : h.scope === "room" ? "channel" : "bot";
              return `- [${sLabel}${h.topic ? `/${h.topic}` : ""}] ${h.text}`;
            })
            .join("\n");
        }

        const out: string[] = [];
        const emitScope = (label: string, s: MemoryScope, tid?: string) => {
          const data = host.store.listScopeStructured(s, tid);
          for (const e of data.resident) {
            if (!topic) out.push(`- [${label}] ${e.text}`);
          }
          for (const tp of data.topics) {
            if (topic && tp.topic !== topic) continue;
            for (const e of tp.entries) out.push(`- [${label}/${tp.topic}] ${e.text}`);
          }
        };
        if (!isGroup && (!scopeFilter || scopeFilter === "team")) emitScope("global", "team");
        if (!scopeFilter || scopeFilter === "bot") emitScope("bot", "bot", actorId);
        if (isGroup && (!scopeFilter || scopeFilter === "room")) emitScope("channel", "room", tctx.roomId ?? tctx.channelId);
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
        "Revise an existing memory entry in place when a fact or preference changes. For L1 `owner`/`fleet`, only `chief` can replace directly; other Bots should use `propose_memory(action='replace', ...)`.",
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
            enum: ["chat", "owner", "fleet", "bot", "channel", "user", "team", "room"],
          },
          target_bot: { type: "string" },
          topic: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["match", "replacement"],
      },
      execute: async (args, tctx) => {
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) return { text: auth.error, isError: true };
        if (auth.scope === "room") return { text: "Group corrections require human review.", isError: true };
        const globalScope = auth.scope === "team" || auth.scope === "user" ? "global" : null;
        if (globalScope && host.ctx.federation?.hasControlPlane()) {
          const res = await host.ctx.federation.mutateControlPlaneMemory({
            action: "replace",
            scope: globalScope,
            match: String(args.match ?? ""),
            text: String(args.replacement ?? ""),
            topic: optionalStr(args.topic),
            tags: normalizeTagsArg(args.tags),
            actor: tctx.botId ?? "chief",
          });
          return {
            text: res.ok ? `Replaced L1 ${globalScope} memory (rev=${res.rev}).` : (res.reason || "No matching entry"),
            isError: !res.ok,
          };
        }
        const del = await host.service.forgetEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          match: String(args.match ?? ""),
          topic: optionalStr(args.topic),
          actor: tctx.botId ?? "bot",
        });
        const add = await host.service.rememberEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          text: String(args.replacement ?? ""),
          topic: optionalStr(args.topic),
          tags: normalizeTagsArg(args.tags),
          source: "replace",
          actor: tctx.botId ?? "bot",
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
        "Remove obsolete or invalidated memory entries matching a query or ID. For L1 `owner`/`fleet`, only `chief` can delete directly.",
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
            enum: ["chat", "owner", "fleet", "bot", "channel", "user", "team", "room"],
          },
          target_bot: { type: "string" },
          topic: { type: "string" },
        },
        required: ["query"],
      },
      execute: async (args, tctx) => {
        const auth = host.resolveAuthorizedScope({
          rawScope: args.scope,
          mode: "write",
          targetBotRef: args.target_bot,
          tctx,
        });
        if (!auth.ok) return { text: auth.error, isError: true };
        if (auth.scope === "room") return { text: "Retire group knowledge in group settings.", isError: true };
        const res = await host.service.forgetEntry({
          scope: auth.scope,
          targetId: auth.targetId,
          remoteBotAddress: auth.remoteBotAddress,
          match: String(args.query ?? ""),
          topic: optionalStr(args.topic),
          actor: tctx.botId ?? "bot",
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
        "Chief-only tool to list, approve, or reject pending L1 (`owner`/`fleet`) memory proposals submitted by tentacle Bots or background review.",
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
        const actorId = tctx.botId || "chief";
        if (!host.service.isChiefBot(actorId)) {
          return { text: "Only chief may review global memory proposals.", isError: true };
        }
        if (host.ctx.federation?.hasControlPlane()) {
          await host.ctx.federation.syncMemoryFromControlPlane().catch(() => undefined);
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
        const res = await host.service.reviewProposal(
          id,
          args.action,
          `${actorId}@${host.ctx.federation?.hostId ?? "local"}`,
          optionalStr(args.reason),
        );
        return {
          text: res.ok ? `Proposal ${id} ${args.action}d.` : (res.reason || "Failed"),
          isError: !res.ok,
        };
      },
    },
    host.ctx,
  );
}
