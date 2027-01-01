import path from "node:path";

import type { HistoryMessage } from "@mizar/sdk";
import type { Context } from "cordis";

import { expandHomePath, resolveDefaultMemoryDir } from "./config.js";
import type {
  ControlPlaneMemoryEntry,
  ControlPlaneMemoryProposal,
} from "./control-plane-memory.js";
import { parseBotAddress } from "./federation.js";
import { Service } from "./runtime.js";
import {
  MemoryStore,
  assertMemoryScope,
  dmMemoryChannelId,
  parseDelegatedWorkContext,
  resolveMemorySubjectKey,
  type MemoryScope,
} from "./memory.js";
import { MemoryIndexStore } from "./memory-index.js";
import { currentRequest } from "./group-memory/input.js";
import { runMemoryIdleReview } from "./memory-reviewer.js";
import { registerMemoryTools } from "./memory-tools.js";

export interface ChiefAuthoritySnapshot {
  uuid: string;
  epoch: number;
}

export interface MemoryServiceConfig {
  memoryDir?: string;
  /** SQLite index file path (default `<memoryDir>/memory-index.sqlite`, `false` for `:memory:`) */
  indexDbFile?: string | false;
  /** Enable automatic idle memory review after turns (default true; skipped in mock mode) */
  autoReview?: boolean;
  /** Enable turn-start BM25 auto-recall of topic entries (default true) */
  autoRecall?: boolean;
}

export interface ChannelMemoryRegistration {
  platform: string;
  suppressOwnerInGroup?: boolean;
}

const MEMORY_GOVERNANCE_RULES = [
  "<memory_scopes>",
  "## Octopus Neural Memory Scopes",
  "- `global`: Single shared L1 memory (owner preferences, cluster topology, project rules) synced via the Control Plane to all Bots (excluded inside external group channels). Use `topic` slugs (e.g. `owner`, `infra`, `juya-daily`) to organize entries. Only `chief` writes directly; other Bots submit suggestions via `propose_memory`.",
  "- `bot`: This Bot's own local specialist experience, host lessons, and project notes (`MEMORY.md` + `<topic>.md`). `chief` may pass `target_bot` (including `bot@host`) to inspect or maintain any Bot's local memory.",
  "- `channel`: Optional group-channel memory registered dynamically by external channel plugins (isolated to that group chat).",
  "- Include 2-4 bilingual synonym `tags` when saving memories so BM25 recall finds entries across phrasing variations.",
  "- Tools: `remember`, `propose_memory`, `replace_memory`, `forget`, `recall`, and (Chief-only) `review_proposals`.",
  "</memory_scopes>",
].join("\n");

export function resolveUserMemoryTargetId(
  userId?: string,
  platform?: string,
  isOwner?: boolean,
  accountId?: string,
  botUuid?: string,
): string {
  const user = String(userId ?? "").trim();
  const plat = String(platform ?? "").trim().toLowerCase();
  const account = String(accountId ?? "").trim();
  const uuid = String(botUuid ?? "").trim().toLowerCase();
  if (!user || !plat || !account || !uuid) {
    throw new Error(
      "Incomplete memory identity context: platform, accountId, userId, and botUuid are required.",
    );
  }
  const prefix = isOwner ? "owner" : "guest";
  return [
    prefix,
    encodeURIComponent(plat),
    encodeURIComponent(account),
    encodeURIComponent(user),
    encodeURIComponent(uuid),
  ].join(":");
}

function optionalStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t || t === "null" || t === "undefined") return undefined;
  return t;
}

export function normalizeMemoryScopeInput(
  raw: unknown,
  isGroup: boolean,
): MemoryScope | null {
  if (raw === undefined || raw === null) {
    return isGroup ? "channel" : "bot";
  }
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "global" || s === "bot" || s === "channel") return s;
  return null;
}

export function toGlobalScopeName(scope: MemoryScope): "global" | null {
  return scope === "global" ? "global" : null;
}

/**
 * Octopus Neural Memory Service (`ctx.megrezMemory`):
 * - L1 Global SSOT (`global`): stored on Control Plane (`cp-node`) with monotonic `memory_rev`,
 *   mirrored locally to `~/.megrez/memory/team/` as a read-only offline view.
 * - L2 Local Tentacle (`bot`): stored on each Bot's own host (`~/.megrez/memory/bots/<botId>/`).
 * - L3 Channel (`channel` -> `rooms/<id>/`): isolated per group channel or private conversation.
 * - Indexing: SQLite FTS5 + CJK Bigram BM25 with synonym `tags`, KV-cache-stable frozen snapshots,
 *   incremental `<memory_delta>`, and turn-start `<memory_recall>`.
 */
export class MemoryService extends Service<MemoryServiceConfig> {
  static readonly inject = {
    optional: ["mizar", "health", "federation", "team"],
  };

  readonly store: MemoryStore;
  readonly index: MemoryIndexStore;
  private readonly autoReviewEnabled: boolean;
  private readonly autoRecallEnabled: boolean;
  private readonly reviewTimers = new Map<string, NodeJS.Timeout>();
  private readonly reviewingKeys = new Set<string>();
  private readonly reviewFailures = new Map<string, number>();
  private readonly channelRegistrations = new Map<string, ChannelMemoryRegistration>();
  private memoryRev = 0;
  private cachedProposals: ControlPlaneMemoryProposal[] = [];
  private stopping = false;

  constructor(ctx: Context, config: MemoryServiceConfig = {}) {
    super(ctx, "megrezMemory", false);
    this.config = config;
    const dir = config.memoryDir
      ? path.resolve(expandHomePath(config.memoryDir))
      : resolveDefaultMemoryDir();
    this.store = new MemoryStore(dir);

    const dbPath =
      config.indexDbFile === false
        ? ":memory:"
        : config.indexDbFile
          ? path.resolve(expandHomePath(config.indexDbFile))
          : path.join(dir, "memory-index.sqlite");
    this.index = new MemoryIndexStore(dbPath);
    this.autoReviewEnabled = config.autoReview !== false;
    this.autoRecallEnabled = config.autoRecall !== false;
  }

  /**
   * Koishi plugin extension hook: external channel plugins (e.g. SnowLuma, Telegram)
   * opt into isolated `channel` memory scopes with auto-dispose on plugin unload.
   */
  registerChannelMemory(scopeCtx: Context, spec: ChannelMemoryRegistration): void {
    const key = spec.platform.trim().toLowerCase();
    if (!key) return;
    this.channelRegistrations.set(key, {
      platform: key,
      suppressOwnerInGroup: spec.suppressOwnerInGroup !== false,
    });
    scopeCtx.on("dispose", () => {
      this.channelRegistrations.delete(key);
    });
  }

  isChannelMemoryPlatform(platform?: string): boolean {
    if (!platform) return false;
    return this.channelRegistrations.has(platform.trim().toLowerCase());
  }

  isChiefBot(botId?: string): boolean {
    const id = botId?.trim();
    if (!id) return false;
    return Boolean(this.ctx.team?.isMainBot(id));
  }

  getMemoryRev(): number {
    return this.memoryRev;
  }

  getPendingProposals(): ControlPlaneMemoryProposal[] {
    if (!this.ctx.federation?.hasControlPlane()) return [];
    return this.cachedProposals.filter((p) => p.status === "pending");
  }

  /**
   * Called by FederationService whenever Control Plane `memory_rev` advances.
   * Updates the local global Markdown mirror and re-syncs SQLite deltas.
   */
  applyControlPlaneSync(payload: {
    rev: number;
    entries: ControlPlaneMemoryEntry[];
    proposals: ControlPlaneMemoryProposal[];
  }): void {
    for (const entry of payload.entries) {
      if (entry.scope !== "global") {
        throw new Error("Unsupported global memory scope in Control Plane sync: " + String(entry.scope));
      }
    }
    for (const proposal of payload.proposals ?? []) {
      if (proposal.targetScope !== "global") {
        throw new Error("Unsupported global memory proposal scope in Control Plane sync: " + String(proposal.targetScope));
      }
    }
    const globalEntries = payload.entries.filter((e) => !e.deleted);
    this.store.replaceSharedMirror("global", globalEntries);
    this.index.syncFromMarkdown(this.store, { recordDeltas: true });
    this.memoryRev = payload.rev;
    this.cachedProposals = payload.proposals ?? [];
  }

  private resolveAuthorizedScope(opts: {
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
      lifelineKey?: string;
      delegatedWorkId?: string;
      delegatedAttemptId?: string;
    };
  }): { ok: true; scope: MemoryScope; targetId?: string; remoteBotAddress?: string } | { ok: false; error: string } {
    const isGroup = Boolean(opts.tctx.isGroup);
    const isOwner = opts.tctx.isOwner === true;
    const actorId = opts.tctx.botId?.trim();
    if (!actorId) {
      return { ok: false, error: "Missing trusted bot identity context." };
    }
    const delegation = parseDelegatedWorkContext(opts.tctx);
    if (delegation.state !== "none") {
      return {
        ok: false,
        error: delegation.state === "invalid"
          ? "Invalid delegated work context."
          : "Delegated work context cannot authorize memory scopes.",
      };
    }
    let resolvedUser: string | undefined;
    if (!isGroup) {
      try {
        resolvedUser = resolveUserMemoryTargetId(
          opts.tctx.userId,
          opts.tctx.platform,
          isOwner,
          opts.tctx.accountId,
          this.ctx.team?.getBot(actorId)?.uuid,
        );
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const hasExplicitScope = opts.rawScope !== undefined && opts.rawScope !== null;
    const scope = hasExplicitScope
      ? normalizeMemoryScopeInput(opts.rawScope, isGroup)
      : isGroup
        ? "channel"
        : isOwner
          ? "bot"
          : "channel";
    if (!scope) {
      return {
        ok: false,
        error: `Unsupported scope "${String(opts.rawScope)}". Use "global", "bot", or "channel".`,
      };
    }
    const isChief = this.isChiefBot(actorId);
    if (scope === "global") {
      if (isGroup) {
        return {
          ok: false,
          error: "Global memory is strictly excluded inside external group channels.",
        };
      }
      if (!isOwner) {
        return {
          ok: false,
          error: "Global memory is only accessible in an authorized private governance context.",
        };
      }
      if (opts.mode === "write" && !isChief) {
        return {
          ok: false,
          error: "Only chief can write global memory directly. Use propose_memory to submit a proposal.",
        };
      }
      return { ok: true, scope: "global" };
    }
    if (scope === "channel") {
      if (isGroup) {
        const roomId = (opts.tctx.roomId ?? opts.tctx.channelId)?.trim();
        if (!roomId) return { ok: false, error: "Cannot resolve current channel/room ID." };
        if (roomId.startsWith("fed:")) {
          return { ok: false, error: "Federated room memory belongs to the Control Plane." };
        }
        return { ok: true, scope: "channel", targetId: roomId };
      }
      if (!resolvedUser) {
        return { ok: false, error: "Incomplete trusted identity context." };
      }
      return {
        ok: true,
        scope: "channel",
        targetId: dmMemoryChannelId(actorId, resolvedUser),
      };
    }
    if (isGroup) {
      return {
        ok: false,
        error: "Bot memory is not accessible from external group channels.",
      };
    }
    if (!isOwner) {
      return {
        ok: false,
        error: "Bot memory is only accessible in the owner's private context.",
      };
    }
    const requestedBotRef = optionalStr(opts.targetBotRef);
    if (!requestedBotRef) {
      return { ok: true, scope: "bot", targetId: actorId };
    }
    const localHost = this.ctx.federation?.hostId ?? "local";
    if (requestedBotRef.includes("@")) {
      const parsed = parseBotAddress(requestedBotRef, localHost);
      if (parsed.hostId.toLowerCase() !== localHost.toLowerCase()) {
        if (!isChief) {
          return { ok: false, error: "Only chief can inspect or maintain remote bots' memory." };
        }
        return { ok: true, scope: "bot", targetId: parsed.botId, remoteBotAddress: parsed.canonical };
      }
      const localTarget = this.ctx.team?.findBotByRef(parsed.botId);
      if (!localTarget) return { ok: false, error: `Bot "${requestedBotRef}" not found.` };
      if (localTarget.id !== actorId && !isChief) {
        return { ok: false, error: "Only chief can access another Bot's memory." };
      }
      return {
        ok: true,
        scope: "bot",
        targetId: localTarget.id,
        ...(localTarget.id !== actorId ? { remoteBotAddress: `${localTarget.id}@${localHost}` } : {}),
      };
    }
    const targetBot = this.ctx.team?.findBotByRef(requestedBotRef);
    if (!targetBot) return { ok: false, error: `Bot "${requestedBotRef}" not found.` };
    if (targetBot.id !== actorId && !isChief) {
      return { ok: false, error: "Only chief can access another Bot's memory." };
    }
    return {
      ok: true,
      scope: "bot",
      targetId: targetBot.id,
      ...(targetBot.id !== actorId ? { remoteBotAddress: `${targetBot.id}@${localHost}` } : {}),
    };
  }

  async rememberEntry(opts: {
    scope: string;
    targetId?: string;
    remoteBotAddress?: string;
    text: string;
    topic?: string;
    tags?: string[];
    source: string;
    actor: string;
    pinned?: boolean;
    until?: string;
    chiefAuthority?: ChiefAuthoritySnapshot;
  }): Promise<{ ok: boolean; message: string }> {
    let scope: MemoryScope;
    try {
      scope = assertMemoryScope(opts.scope);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    if (opts.remoteBotAddress) {
      if (scope !== "bot") {
        return { ok: false, message: "Remote bot memory only supports the bot scope." };
      }
      if (!this.ctx.federation) {
        return { ok: false, message: "Federation unavailable for remote bot memory." };
      }
      if (!this.ctx.federation.hasControlPlane()) {
        return { ok: false, message: "Control Plane unavailable for remote bot memory." };
      }
      try {
        const remote = await this.ctx.federation.proxyRemoteBotMemory(
          opts.remoteBotAddress,
          "mutate",
          {
            action: "add",
            text: opts.text,
            topic: opts.topic,
            tags: opts.tags,
            pinned: opts.pinned,
            until: opts.until,
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
        if (remote.ok !== true) {
          return { ok: false, message: String(remote.reason ?? remote.error ?? "Remote bot memory mutation failed") };
        }
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, message: `Saved remote bot memory on ${opts.remoteBotAddress}.` };
    }
    const globalScope = toGlobalScopeName(scope);
    if (globalScope) {
      if (!this.ctx.federation?.hasControlPlane()) {
        return { ok: false, message: "Global memory is owned by the Control Plane and unavailable offline." };
      }
      let res: {
        ok: boolean;
        rev?: number;
        entry?: ControlPlaneMemoryEntry | null;
        changes?: number;
        reason?: string;
      };
      try {
        res = await this.ctx.federation.mutateControlPlaneMemory(
          {
            action: "add",
            scope: globalScope,
            topic: opts.topic,
            text: opts.text,
            tags: opts.tags,
            pinned: opts.pinned,
            until: opts.until,
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
      if (!res.ok) return { ok: false, message: res.reason || "Failed to save global memory" };
      return {
        ok: true,
        message: `Saved global memory on Control Plane (rev=${res.rev ?? this.memoryRev}).`,
      };
    }
    const res = await this.store.remember({
      scope,
      targetId: opts.targetId,
      topic: opts.topic,
      tags: opts.tags,
      text: opts.text,
      source: opts.source,
      actor: opts.actor,
      pinned: opts.pinned,
      until: opts.until,
    });
    this.index.syncFromMarkdown(this.store, { recordDeltas: true });
    return {
      ok: true,
      message: `Saved memory to ${scope}${opts.targetId ? `:${opts.targetId}` : ""}${res.topic ? `/${res.topic}` : ""}.`,
    };
  }

  async proposeEntry(opts: {
    fromBot: string;
    targetScope?: "global";
    action?: "add" | "replace" | "forget";
    topic?: string;
    text: string;
    matchText?: string;
    tags?: string[];
    reason?: string;
  }): Promise<{ ok: boolean; id?: string; deduplicated?: boolean; message: string }> {
    const cleanText = String(opts.text ?? "").replace(/\s+/g, " ").trim();
    if (!cleanText) return { ok: false, message: "Proposal text is required." };

    if (!this.ctx.federation?.hasControlPlane()) {
      return { ok: false, message: "Control Plane unavailable; global memory proposals require the Control Plane." };
    }
    if (opts.targetScope !== undefined && opts.targetScope !== "global") {
      return { ok: false, message: `Unsupported memory scope "${String(opts.targetScope)}". Use "global".` };
    }
    let res: {
      ok: boolean;
      proposal?: ControlPlaneMemoryProposal;
      deduplicated?: boolean;
      reason?: string;
    };
    try {
      res = await this.ctx.federation.submitControlPlaneProposal({
        fromBot: opts.fromBot,
        targetScope: "global",
        action: opts.action ?? "add",
        topic: opts.topic,
        text: cleanText,
        matchText: opts.matchText,
        tags: opts.tags,
        reason: opts.reason,
      });
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    if (!res.ok) return { ok: false, message: res.reason || "Failed to submit proposal" };
    return {
      ok: true,
      id: res.proposal?.id,
      deduplicated: res.deduplicated,
      message: res.deduplicated
        ? `Proposal already pending (${res.proposal?.id}).`
        : `Submitted global memory proposal (${res.proposal?.id}) for Chief/Owner approval.`,
    };
  }

  async reviewProposal(
    id: string,
    decision: "approve" | "reject",
    reviewer: string,
    reason?: string,
    chiefAuthority?: ChiefAuthoritySnapshot,
  ): Promise<{ ok: boolean; reason?: string }> {
    if (!this.ctx.federation?.hasControlPlane()) {
      return { ok: false, reason: "Control Plane unavailable; global memory proposals can only be reviewed on the Control Plane." };
    }
    try {
      const res = await this.ctx.federation.reviewControlPlaneProposal(
        id,
        decision,
        reviewer,
        reason,
        chiefAuthority,
      );
      return { ok: res.ok, reason: res.reason };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async forgetEntry(opts: {
    scope: string;
    targetId?: string;
    remoteBotAddress?: string;
    match: string;
    topic?: string;
    actor: string;
    chiefAuthority?: ChiefAuthoritySnapshot;
  }): Promise<{ ok: boolean; removed: number; reason?: string }> {
    let scope: MemoryScope;
    try {
      scope = assertMemoryScope(opts.scope);
    } catch (err) {
      return { ok: false, removed: 0, reason: err instanceof Error ? err.message : String(err) };
    }
    if (opts.remoteBotAddress) {
      if (scope !== "bot") {
        return { ok: false, removed: 0, reason: "Remote bot memory only supports the bot scope." };
      }
      if (!this.ctx.federation) {
        return { ok: false, removed: 0, reason: "Federation unavailable for remote bot memory." };
      }
      if (!this.ctx.federation.hasControlPlane()) {
        return { ok: false, removed: 0, reason: "Control Plane unavailable for remote bot memory." };
      }
      try {
        const res = await this.ctx.federation.proxyRemoteBotMemory(
          opts.remoteBotAddress,
          "mutate",
          {
            action: "forget",
            match: opts.match,
            topic: opts.topic,
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
        if (res.ok !== true) {
          return { ok: false, removed: 0, reason: String(res.reason ?? res.error ?? "Remote bot memory mutation failed") };
        }
        return { ok: true, removed: Number(res.removed ?? 0) };
      } catch (err) {
        return { ok: false, removed: 0, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    const globalScope = toGlobalScopeName(scope);
    if (globalScope) {
      if (!this.ctx.federation?.hasControlPlane()) {
        return { ok: false, removed: 0, reason: "Global memory is owned by the Control Plane and unavailable offline." };
      }
      try {
        const res = await this.ctx.federation.mutateControlPlaneMemory(
          {
            action: "forget",
            scope: globalScope,
            id: opts.match,
            match: opts.match,
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
        return { ok: res.ok, removed: res.changes ?? 0, reason: res.reason };
      } catch (err) {
        return { ok: false, removed: 0, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    const targetId = opts.targetId;
    let totalRemoved = 0;
    const topicsToTry: Array<string | undefined> = opts.topic
      ? [opts.topic]
      : [undefined, ...this.store.readScope(scope, targetId).topics];
    for (const tp of topicsToTry) {
      const res = await this.store.forget({
        scope,
        targetId,
        topic: tp,
        query: opts.match,
        actor: opts.actor,
      });
      totalRemoved += res.removed.length;
      if (totalRemoved > 0 && !opts.topic) break;
    }
    if (totalRemoved > 0) this.index.syncFromMarkdown(this.store, { recordDeltas: true });
    return { ok: totalRemoved > 0, removed: totalRemoved, ...(totalRemoved === 0 ? { reason: "No matching memory found" } : {}) };
  }

  async pinEntry(opts: {
    scope: string;
    targetId?: string;
    match: string;
    pinned: boolean;
    actor: string;
    chiefAuthority?: ChiefAuthoritySnapshot;
  }): Promise<{ ok: boolean; reason?: string }> {
    let scope: MemoryScope;
    try {
      scope = assertMemoryScope(opts.scope);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const globalScope = toGlobalScopeName(scope);
    if (globalScope) {
      if (!this.ctx.federation?.hasControlPlane()) {
        return { ok: false, reason: "Global memory is owned by the Control Plane and unavailable offline." };
      }
      try {
        const res = await this.ctx.federation.mutateControlPlaneMemory(
          {
            action: "pin",
            scope: globalScope,
            id: opts.match,
            match: opts.match,
            pinned: opts.pinned,
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
        return { ok: res.ok, reason: res.reason };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    const res = await this.store.setEntryPin({
      scope,
      targetId: opts.targetId,
      match: opts.match,
      pinned: opts.pinned,
      actor: opts.actor,
    });
    if (res.updated) this.index.syncFromMarkdown(this.store, { recordDeltas: true });
    return { ok: res.updated, ...(res.updated ? {} : { reason: "No matching memory entry" }) };
  }

  async moveEntryBetweenScopes(opts: {
    botId: string;
    from: "own" | "global";
    to: "own" | "global";
    match: string;
    actor: string;
    chiefAuthority?: ChiefAuthoritySnapshot;
  }): Promise<{ ok: boolean; reason?: string }> {
    const toInternal = (s: "own" | "global"): { scope: MemoryScope; targetId?: string } =>
      s === "global" ? { scope: "global" } : { scope: "bot", targetId: opts.botId };
    const src = toInternal(opts.from);
    const dst = toInternal(opts.to);
    const structured = this.store.listScopeStructured(src.scope, src.targetId);
    const all = [
      ...structured.resident,
      ...structured.topics.flatMap((tp) => tp.entries),
    ];
    const needle = opts.match.trim().toLowerCase();
    const hit =
      all.find((e) => e.id.toLowerCase() === needle)
      ?? all.find((e) => e.text.toLowerCase() === needle)
      ?? all.find((e) => e.text.toLowerCase().includes(needle));
    if (!hit) return { ok: false, reason: "Memory entry not found" };

    const addRes = await this.rememberEntry({
      scope: dst.scope,
      targetId: dst.targetId,
      text: hit.text,
      topic: hit.topic || undefined,
      tags: hit.tags,
      pinned: hit.pinned,
      until: hit.until ?? undefined,
      source: "move",
      actor: opts.actor,
      chiefAuthority: opts.chiefAuthority,
    });
    if (!addRes.ok) return { ok: false, reason: addRes.message };

    await this.forgetEntry({
      scope: src.scope,
      targetId: src.targetId,
      match: hit.id || hit.text,
      topic: hit.topic || undefined,
      actor: opts.actor,
      chiefAuthority: opts.chiefAuthority,
    });
    return { ok: true };
  }

  async runTidy(opts: {
    botId: string;
    scope?: string;
    actor: string;
    chiefAuthority?: ChiefAuthoritySnapshot;
  }): Promise<{ ok: boolean; changes: number; note: string }> {
    let changes = 0;
    const now = Date.now();
    let requestedScope: MemoryScope | undefined;
    if (opts.scope !== undefined) {
      try {
        requestedScope = assertMemoryScope(opts.scope);
      } catch (err) {
        return { ok: false, changes: 0, note: err instanceof Error ? err.message : String(err) };
      }
      if (requestedScope === "channel") {
        return { ok: false, changes: 0, note: "Channel memory tidy is not supported here." };
      }
    }
    if (requestedScope === "global" && !this.ctx.federation?.hasControlPlane()) {
      return { ok: false, changes: 0, note: "Global memory is owned by the Control Plane and unavailable offline." };
    }
    if (this.ctx.federation?.hasControlPlane() && (!requestedScope || requestedScope === "global")) {
      try {
        const res = await this.ctx.federation.mutateControlPlaneMemory(
          {
            action: "tidy",
            scope: "global",
            actor: opts.actor,
          },
          opts.chiefAuthority,
        );
        if (res.ok && res.changes) changes += res.changes;
        if (!res.ok) {
          return { ok: false, changes, note: res.reason || "Failed to tidy global memory" };
        }
      } catch (err) {
        return { ok: false, changes, note: err instanceof Error ? err.message : String(err) };
      }
    }
    if (!requestedScope || requestedScope === "bot") {
      const structured = this.store.listScopeStructured("bot", opts.botId);
      const seen = new Set<string>();
      const all = [...structured.resident, ...structured.topics.flatMap((tp) => tp.entries)];
      for (const e of all) {
        const untilMs = e.until ? Date.parse(`${e.until}T23:59:59.999Z`) : null;
        const expired = !e.pinned && untilMs != null && Number.isFinite(untilMs) && untilMs < now;
        const norm = e.text.trim().toLowerCase();
        const dup = !e.pinned && seen.has(norm);
        if (expired || dup) {
          const r = await this.store.removeExactEntry({
            scope: "bot",
            targetId: opts.botId,
            topic: e.topic || undefined,
            text: e.text,
            actor: `${opts.actor}:tidy`,
          });
          if (r.removed.length > 0) changes += r.removed.length;
        } else {
          seen.add(norm);
        }
      }
      if (changes > 0) this.index.syncFromMarkdown(this.store, { recordDeltas: true });
    }

    return {
      ok: true,
      changes,
      note: changes > 0 ? "已清理过期与重复记忆" : "所有记忆均为有效最新状态",
    };
  }

  inspectBotLocalMemory(botId: string) {
    return this.store.listScopeStructured("bot", botId);
  }

  async mutateLocalBotMemory(
    botId: string,
    params: Record<string, unknown>,
  ): Promise<{ ok: boolean; removed?: number; message?: string; reason?: string }> {
    const action = String(params.action || "add");
    const actor = String(params.actor || "chief@remote");
    if (action === "add") {
      const res = await this.store.remember({
        scope: "bot",
        targetId: botId,
        topic: optionalStr(params.topic),
        tags: Array.isArray(params.tags) ? params.tags.map(String) : undefined,
        text: String(params.text ?? ""),
        pinned: Boolean(params.pinned),
        until: optionalStr(params.until),
        source: "chief-remote",
        actor,
      });
      this.index.syncFromMarkdown(this.store, { recordDeltas: true });
      return { ok: true, message: `Saved to ${botId}${res.topic ? `/${res.topic}` : ""}` };
    }
    if (action === "forget") {
      const r = await this.forgetEntry({
        scope: "bot",
        targetId: botId,
        match: String(params.match ?? params.text ?? ""),
        topic: optionalStr(params.topic),
        actor,
      });
      return { ok: r.ok, removed: r.removed, reason: r.reason };
    }
    if (action === "pin") {
      return this.pinEntry({
        scope: "bot",
        targetId: botId,
        match: String(params.match ?? params.id ?? ""),
        pinned: Boolean(params.pinned),
        actor,
      });
    }
    return { ok: false, reason: `Unsupported remote bot memory action: ${action}` };
  }

  async getStructuredOverview(botId: string) {
    if (this.ctx.federation?.hasControlPlane()) {
      await this.ctx.federation.syncMemoryFromControlPlane().catch(() => undefined);
    }
    this.index.syncFromMarkdown(this.store, { recordDeltas: false });
    const own = this.store.listScopeStructured("bot", botId);
    const global = this.store.listScopeStructured("global");

    const proposals = this.getPendingProposals().map((p) => ({
      id: p.id,
      status: p.status,
      from_bot: p.fromBot,
      target_scope: "global",
      topic: p.topic,
      tags: p.tags,
      reason: `${p.fromBot} → 全局记忆${p.topic ? ` (#${p.topic})` : ""}${p.reason ? ` · ${p.reason}` : ""}`,
      edits:
        p.action === "forget"
          ? [{ op: "remove", match: p.matchText || p.text }]
          : p.action === "replace"
            ? [{ op: "replace", match: p.matchText || "", replaceWith: p.text }]
            : [{ op: "add", line: p.text }],
      created_at: p.createdAt,
    }));

    return {
      botId,
      memoryRev: this.memoryRev,
      own,
      global,
      proposals,
    };
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.health?.claim("memory", this.ctx);

    const synced = this.index.syncFromMarkdown(this.store, {
      recordDeltas: false,
    });

    this.ctx.agentPrompts.add(
      {
        id: "megrez-memory-scopes",
        order: 18,
        content: MEMORY_GOVERNANCE_RULES,
      },
      this.ctx,
    );

    await registerMemoryTools({
      ctx: this.ctx,
      service: this,
      store: this.store,
      index: this.index,
      resolveAuthorizedScope: (opts) => this.resolveAuthorizedScope(opts),
    });

    const stats = this.index.getStats();
    reporter?.ok(
      `octopus-md+sqlite active=${stats.activeEntries} topics=${stats.topicEntries} synced=${synced.upserted}`,
    );
  }

  protected async stop(): Promise<void> {
    this.stopping = true;
    for (const timer of this.reviewTimers.values()) {
      clearTimeout(timer);
    }
    this.reviewTimers.clear();
    this.index.close();
  }

  // ── Layer A: Frozen Core Snapshot (KV-Cache Stable) ──

  renderFrozenSnapshot(opts: {
    sessionId: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
  }): string {
    const visibility = {
      botId: opts.botId,
      userId: opts.isGroup ? undefined : opts.userId,
      roomId: opts.isGroup ? opts.roomId : undefined,
      isGroup: opts.isGroup,
    };
    this.index.markSessionCursor(opts.sessionId, undefined, resolveMemorySubjectKey(visibility));
    return this.store.renderFrozenPromptSection({
      sessionId: opts.sessionId,
      ...visibility,
    });
  }

  /**
   * Two-phase snapshot for engines (e.g. agy ACP) whose systemPrompt must be sent in
   * `session/new` before the real sessionId is assigned. Call `bindFrozenSnapshot` once
   * the sessionId is returned so the delta cursor aligns with the snapshot's versionSeq.
   */
  prepareFrozenSnapshot(opts: {
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
  }): { content: string; versionSeq: number; subjectKey: string } {
    const visibility = {
      botId: opts.botId,
      userId: opts.isGroup ? undefined : opts.userId,
      roomId: opts.isGroup ? opts.roomId : undefined,
      isGroup: opts.isGroup,
    };
    const versionSeq = this.index.currentVersionSeq();
    const content = this.store.renderPromptSection(visibility);
    return { content, versionSeq, subjectKey: resolveMemorySubjectKey(visibility) };
  }

  bindFrozenSnapshot(
    sessionId: string,
    snapshot: { content: string; versionSeq: number; subjectKey: string },
  ): void {
    if (!snapshot.subjectKey) throw new Error("Missing memory visibility subject key");
    this.index.markSessionCursor(sessionId, snapshot.versionSeq, snapshot.subjectKey);
    this.store.cacheSessionSnapshot(sessionId, snapshot.content, snapshot.subjectKey);
  }

  clearSnapshot(sessionId: string): void {
    this.store.clearSessionSnapshot(sessionId);
    this.index.clearSessionTracking(sessionId);
  }

  // ── Layer B: Incremental Mid-Part Delta (Preserves KV Prefix Cache) ──

  consumeDeltaNotice(opts: {
    sessionId: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
  }): string | null {
    const deltas = this.index.consumeSessionDeltas({
      sessionId: opts.sessionId,
      botId: opts.botId,
      userId: opts.isGroup ? undefined : opts.userId,
      roomId: opts.isGroup ? opts.roomId : undefined,
      isGroup: opts.isGroup,
    });
    if (deltas.length === 0) return null;
    const lines = [
      "<memory_delta>",
      "Memory updates since this conversation part started:",
      ...deltas.map((d) => {
        const label = d.scope;
        const tag = d.targetId && label !== "global" ? label + ":" + d.targetId : label;
        return d.action === "upsert"
          ? "+ [" + tag + "] " + d.text
          : "- [" + tag + "] (removed) " + d.text;
      }),
      "</memory_delta>",
    ];
    return lines.join("\n");
  }

  // ── Layer C: Turn-Start BM25 + Synonym Tags Auto-Recall ──

  buildAutoRecallNotice(opts: {
    sessionId: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
    query: string;
  }): string | null {
    if (!this.autoRecallEnabled) return null;
    const clean = (opts.isGroup ? currentRequest(opts.query)?.text ?? "" : opts.query).trim();
    if (clean.length < 2) return null;

    const hits = this.index.searchBm25({
      query: clean,
      botId: opts.botId,
      userId: opts.isGroup ? undefined : opts.userId,
      roomId: opts.isGroup ? opts.roomId : undefined,
      isGroup: opts.isGroup,
      topicsOnly: true,
      sessionId: opts.sessionId,
      dedupInSession: true,
      limit: 5,
      minScore: 0.45,
    });
    if (hits.length === 0) return null;

    return [
      "<memory_recall>",
      "Relevant topic memories auto-recalled for this turn:",
      ...hits.map((h) => {
        return "- [" + h.scope + "/" + h.topic + "] " + h.text;
      }),
      "</memory_recall>",
    ].join("\n");
  }

  // ── Idle Automatic Memory Review (Local topics direct; global via Proposals) ──

  scheduleIdleReview(opts: {
    lifelineKey: string;
    sessionId: string;
    botId: string;
    userId?: string;
    roomId?: string;
    isGroup: boolean;
    isMainBot?: boolean;
    messages: HistoryMessage[];
    lastSeq: number;
    provider?: string;
    model?: string;
  }): void {
    if (!this.autoReviewEnabled || this.stopping) return;
    if (!this.ctx.mizar?.isRunning || this.ctx.mizar.client.ready?.mockMode) {
      return;
    }

    const prevTimer = this.reviewTimers.get(opts.lifelineKey);
    if (prevTimer) clearTimeout(prevTimer);

    const timer = setTimeout(() => {
      this.reviewTimers.delete(opts.lifelineKey);
      void runMemoryIdleReview(
        {
          ctx: this.ctx,
          service: this,
          store: this.store,
          index: this.index,
          reviewingKeys: this.reviewingKeys,
          reviewFailures: this.reviewFailures,
          isStopping: () => this.stopping,
        },
        opts,
      ).catch(() => undefined);
    }, 2_500);
    timer.unref?.();
    this.reviewTimers.set(opts.lifelineKey, timer);
  }

  inspectMemory(opts?: {
    botId?: string;
    roomId?: string;
    scopeFilter?: string;
    includeAll?: boolean;
    limit?: number;
  }) {
    this.index.syncFromMarkdown(this.store, { recordDeltas: false });
    const filter = {
      botId: opts?.botId,
      roomId: opts?.roomId,
      scopeFilter: opts?.scopeFilter,
      includeAll: opts?.includeAll,
    };
    const entries = this.index.listActiveEntries(opts);
    return {
      memoryDir: this.store.rootDir,
      indexDbPath: this.index.dbPath,
      memoryRev: this.memoryRev,
      stats: this.index.getStats(filter),
      entries,
      retired: this.index.listRetired(5, filter),
      proposals: this.getPendingProposals(),
    };
  }
}
