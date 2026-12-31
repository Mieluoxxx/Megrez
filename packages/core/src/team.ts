import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { Context } from "cordis";

import { Service } from "./runtime.js";
import {
  aggregateExecutionSubstates,
  botStatusSignature,
  deriveAttentionSeverity,
  derivePrimaryState,
  type BotDetailedStatus,
  type BotLiveStatusSnapshot,
  type BotStatusChangeEvent,
} from "./bot-status.js";

import {
  expandHomePath,
  resolveDefaultCoordinationFile,
  resolveMegrezHome,
  type BotCapabilityProfile,
  type MegrezBotConfig,
  type MegrezRoomConfig,
} from "./config.js";
import { CoordinationStore, type DelegatedWorkRecord } from "./coordination.js";
import { wrapSystemReminder } from "./delegation.js";
import { registerTeamTools } from "./team-tools.js";
import { DEFAULT_MEGREZ_IDENTITY } from "./config.js";

export const TEAM_ADMIN_TOOLS = ["create_bot", "update_bot", "stop_bot"] as const;

const VALID_BOT_PROFILES = new Set<BotCapabilityProfile>([
  "main",
  "channel-assistant",
  "qq-assistant",
  "developer",
  "custom",
]);

function parseBotProfile(raw: unknown): BotCapabilityProfile | undefined {
  const s = optionalTrimmed(raw)?.toLowerCase();
  if (!s) return undefined;
  return VALID_BOT_PROFILES.has(s as BotCapabilityProfile)
    ? (s as BotCapabilityProfile)
    : undefined;
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return undefined;
  return trimmed;
}

export function normalizeProviderModel(
  provider?: unknown,
  model?: unknown,
): { provider?: string; model?: string } {
  const p = optionalTrimmed(provider);
  let m = optionalTrimmed(model);
  if (p && m) {
    const prefix = `${p}/`;
    while (m.startsWith(prefix)) {
      m = m.slice(prefix.length);
    }
  }
  return { provider: p, model: m };
}

export function formatProviderModel(provider?: unknown, model?: unknown): string {
  const { provider: p, model: m } = normalizeProviderModel(provider, model);
  return `${p ?? "default"}/${m ?? "default"}`;
}

const TEAM_RULES = [
  "<team_rules>",
  "## How your Bot team works",
  "- Every Bot is a persistent teammate with its own permanent conversation, memory, and workspace — it cannot see your context unless you pass it explicitly.",
  "- Call list_bots() whenever you need the current roster, live statuses, or open delegated works; never guess from memory.",
  "- Pick the lightest collaboration channel that fits:",
  "  - **delegate_work(to, goal, deliver_to?)**: tracked async Call & Return for concrete tasks or specific questions. Write a self-contained goal (objective, relevant paths/context, constraints, expected output). Use deliver_to='user' only when the worker should reply straight to the originating group chat. NEVER delegate thanks, acknowledgements, or \"收到/待命\". After delegating, tell the user briefly and end your turn — results arrive automatically; NEVER poll list_bots().",
  "  - **note_bot(to, note, mode?)**: lightweight one-way message without work-ID tracking. Use mode='silent' (default) for zero-wake FYIs read on the target's next turn; mode='steer' to inject live into a working Bot's next step (stays silent if idle); mode='wake' to steer if working or wake immediately if idle.",
  "  - **ask_back(question, work_id?)**: ONLY when genuinely blocked on a decision or missing info before completing delegated work — yields your turn until answered. For minor ambiguity, pick the safest assumption, finish, and state the assumption briefly.",
  "  - **answer_work(work_id, answer)**: resumes a Bot waiting on ask_back().",
  "  - **cancel_work(work_id, reason?)**: cancels delegated work, retracts pending inbox steers tied to it, and stops/notifies the worker if it is actively executing that work.",
  "- Incoming team messages:",
  "  - `[Delegated Work #W... from ...]`: do NOT narrate plans or progress chatter — run tools silently and return the concise deliverable (or `[PASS]` if nothing needs telling the user).",
  "  - `[Live Steer from ...]`: mid-turn inbox update from a teammate — fold it into your current step without restarting from scratch.",
  "  - `[Ask-Back on Work #W... from ...]`: answer promptly with `answer_work(work_id, answer)` if you can decide, or ask the user only if it requires human approval.",
  "  - `[Delegated work completed]`: synthesize the result clearly for the user without dumping raw internal work IDs unless helpful.",
  "- Never read or interfere with Private Bots, and never bypass workspace or permission boundaries.",
  "</team_rules>",
].join("\n");

const MAIN_BOT_RULES = [
  "## You are a Main Bot (Chief of Staff)",
  "- Handle quick lookups and small fixes directly; delegate multi-step specialized work via delegate_work().",
  "- When ongoing work merits a specialist, call list_bots() first to avoid duplicates, then create_bot() with a short name, role label, and concrete instructions. Report the Bot's exact name in one line.",
  "- Use update_bot() to refine a non-private Bot's name, role, instructions, model, or working folder when asked.",
  "- Use stop_bot() only for emergency interruption of a runaway non-private Bot (cancels its open works, retracts queued steers, and logs a silent note).",
  "- Never take over another Bot's work to circumvent its folder sandbox or privacy rules; report blockers to the user instead.",
  "- Only the human user may delete Bots, change Main Bot status, or access Private Bots.",
].join("\n");

export interface TeamServiceConfig {
  bots?: MegrezBotConfig[];
  mainBotIds?: string[];
  defaultBotId?: string;
  rooms?: MegrezRoomConfig[];
  defaultIdentity?: string;
  defaultPersonality?: string;
  coordinationFile?: string | false;
  workspaceRoot: string;
}

/**
 * Multi-Bot Team Orchestration Service (`ctx.team`).
 *
 * Cleanly separated from `LifelineService` and `MizarService`:
 * owns Bot roster, Main/Private governance, `CoordinationStore`,
 * zero-wake notes, and async `delegate_work` / `ask_back` (`yieldTurn`) collaboration.
 */
export class TeamService extends Service<TeamServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["health", "outbox"],
  };

  readonly coordination: CoordinationStore;
  private readonly bots = new Map<string, MegrezBotConfig>();
  private readonly rooms = new Map<string, MegrezRoomConfig>();
  private readonly activeDelegatedWorkByBot = new Map<string, string>();
  private readonly pendingInboxByWork = new Map<
    string,
    Array<{ lifelineKey: string; messageId: string }>
  >();
  private readonly blockedByBot = new Map<string, { reason: string; at: number }>();
  private readonly lastStatusByBot = new Map<
    string,
    { sig: string; snapshot: BotLiveStatusSnapshot }
  >();
  private readonly statusListeners = new Set<(event: BotStatusChangeEvent) => void>();
  private readonly statusUnsubs: Array<() => void> = [];
  private statusSubscriptionsReady = false;
  private mainBotIds: string[] = [];
  private defaultBotId: string;

  constructor(ctx: Context, config: TeamServiceConfig) {
    super(ctx, "team", false);
    this.config = config;

    const coordPath =
      config.coordinationFile === false
        ? ":memory:"
        : config.coordinationFile
          ? path.resolve(expandHomePath(config.coordinationFile))
          : resolveDefaultCoordinationFile();
    this.coordination = new CoordinationStore(coordPath);

    const configuredBots = config.bots ?? [];
    for (const b of configuredBots) {
      this.bots.set(b.id, b);
    }
    // Hydrate dynamically created/updated Bots persisted in SQLite
    for (const persisted of this.coordination.listPersistedBots<MegrezBotConfig>()) {
      if (!persisted?.id) continue;
      const base = this.bots.get(persisted.id);
      const merged = base ? { ...base, ...persisted } : persisted;
      const norm = normalizeProviderModel(merged.provider, merged.model);
      const changed = norm.provider !== merged.provider || norm.model !== merged.model;
      const clean: MegrezBotConfig = {
        ...merged,
        ...(norm.provider ? { provider: norm.provider } : { provider: undefined }),
        ...(norm.model ? { model: norm.model } : { model: undefined }),
      };
      this.bots.set(clean.id, clean);
      if (changed) {
        this.coordination.upsertPersistedBot(
          clean.id,
          clean as unknown as Record<string, unknown>,
        );
      }
    }
    if (this.bots.size === 0) {
      this.bots.set("chief", {
        id: "chief",
        name: "Chief",
        role: "Chief of Staff",
        identity: config.defaultIdentity ?? DEFAULT_MEGREZ_IDENTITY,
        ...(config.defaultPersonality
          ? { personality: config.defaultPersonality }
          : {}),
      });
    }

    // Ensure every Bot (configured or dynamically created) has an immutable persisted UUID.
    for (const [id, b] of Array.from(this.bots.entries())) {
      const uuid = b.uuid?.trim();
      if (!uuid) {
        const withUuid: MegrezBotConfig = { ...b, uuid: randomUUID() };
        this.bots.set(id, withUuid);
        this.coordination.upsertPersistedBot(
          id,
          withUuid as unknown as Record<string, unknown>,
        );
      }
    }

    for (const r of config.rooms ?? []) {
      this.rooms.set(r.id, r);
    }

    const mains: string[] = [];
    for (const id of config.mainBotIds ?? []) {
      const b = this.bots.get(id);
      if (b && !b.private && !mains.includes(id)) mains.push(id);
    }
    this.mainBotIds = mains;
    this.defaultBotId =
      (config.defaultBotId && this.bots.has(config.defaultBotId)
        ? config.defaultBotId
        : mains[0]) ?? Array.from(this.bots.keys())[0]!;
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.health?.claim("team", this.ctx);
    this.ensureStatusSubscriptions();

    this.ctx.agentPrompts.add(
      {
        id: "megrez-team-rules",
        order: 15,
        content: TEAM_RULES,
      },
      this.ctx,
    );

    await this.registerTeamTools();
    reporter?.ok(`bots=${this.bots.size} main=${this.mainBotIds.join(",")}`);
  }

  protected async stop(): Promise<void> {
    for (const off of this.statusUnsubs.splice(0)) off();
    this.statusSubscriptionsReady = false;
    this.coordination.close();
  }

  private ensureStatusSubscriptions(): void {
    if (this.statusSubscriptionsReady) return;
    this.statusSubscriptionsReady = true;

    this.statusUnsubs.push(
      this.coordination.onWorkChange((work) => {
        this.notifyBotStatusMaybeChanged(work.calleeBotId);
      }),
    );

    if (typeof this.ctx.lifeline?.onBotStatusChange === "function") {
      this.statusUnsubs.push(
        this.ctx.lifeline.onBotStatusChange((botId) => {
          // Clear explicit blocked marker once the bot starts executing or finishes a new turn.
          if (this.blockedByBot.has(botId) && this.ctx.lifeline.getBotActiveTurns(botId).length > 0) {
            this.blockedByBot.delete(botId);
          }
          this.notifyBotStatusMaybeChanged(botId);
        }),
      );
    }

    if (typeof this.ctx.outbox?.onEvent === "function") {
      this.statusUnsubs.push(
        this.ctx.outbox.onEvent((_event, payload) => {
          const botId = typeof payload.bot_id === "string" ? payload.bot_id : "";
          if (botId) {
            this.notifyBotStatusMaybeChanged(botId);
          } else {
            for (const id of this.bots.keys()) {
              this.notifyBotStatusMaybeChanged(id);
            }
          }
        }),
      );
    }
  }

  onBotStatusChange(cb: (event: BotStatusChangeEvent) => void): () => void {
    this.ensureStatusSubscriptions();
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  setBotBlocked(botId: string, reason = "Blocked waiting for owner input"): void {
    const clean = reason.trim() || "Blocked waiting for owner input";
    this.blockedByBot.set(botId, { reason: clean, at: Date.now() });
    this.notifyBotStatusMaybeChanged(botId);
  }

  clearBotBlocked(botId: string): void {
    if (this.blockedByBot.delete(botId)) {
      this.notifyBotStatusMaybeChanged(botId);
    }
  }

  notifyBotStatusMaybeChanged(botId: string): void {
    if (!botId) return;
    const snapshot = this.getBotLiveStatusDetail(botId);
    const sig = botStatusSignature(snapshot);
    const prev = this.lastStatusByBot.get(botId);
    if (prev && prev.sig === sig) return;
    const previousStatus = prev?.snapshot.status;
    const substateOnly = Boolean(
      prev &&
        prev.snapshot.status === snapshot.status &&
        prev.snapshot.primaryState === snapshot.primaryState &&
        prev.snapshot.activeCount === snapshot.activeCount &&
        prev.snapshot.queuedCount === snapshot.queuedCount &&
        prev.snapshot.dmDoneAt === snapshot.dmDoneAt &&
        prev.snapshot.severity === snapshot.severity &&
        prev.snapshot.reason === snapshot.reason &&
        prev.snapshot.substate !== snapshot.substate,
    );
    this.lastStatusByBot.set(botId, { sig, snapshot });
    if (this.statusListeners.size === 0) return;
    const event: BotStatusChangeEvent = {
      botId,
      snapshot,
      ...(previousStatus ? { previousStatus } : {}),
      substateOnly,
    };
    for (const cb of this.statusListeners) {
      try {
        cb(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  // ── Roster & Queries ──

  listBots(): MegrezBotConfig[] {
    return Array.from(this.bots.values());
  }

  getBot(id: string): MegrezBotConfig | undefined {
    return this.bots.get(id);
  }

  getBotByUuid(uuid: string): MegrezBotConfig | undefined {
    const q = uuid.trim().toLowerCase();
    if (!q) return undefined;
    for (const b of this.bots.values()) {
      if (b.uuid?.trim().toLowerCase() === q) return b;
    }
    return undefined;
  }

  upsertBotDirect(bot: MegrezBotConfig): MegrezBotConfig {
    const existing = this.bots.get(bot.id);
    const norm = normalizeProviderModel(bot.provider, bot.model);
    const uuid = existing?.uuid?.trim() || bot.uuid?.trim() || randomUUID();
    const clean: MegrezBotConfig = {
      ...bot,
      uuid,
      ...(norm.provider ? { provider: norm.provider } : { provider: undefined }),
      ...(norm.model ? { model: norm.model } : { model: undefined }),
    };
    this.bots.set(clean.id, clean);
    this.coordination.upsertPersistedBot(
      clean.id,
      clean as unknown as Record<string, unknown>,
    );
    return clean;
  }

  removeBotDirect(id: string): boolean {
    if (!id || this.isMainBot(id)) return false;
    const existed = this.bots.delete(id);
    this.coordination.deletePersistedBot(id);
    return existed;
  }

  getDefaultBot(): MegrezBotConfig {
    return this.bots.get(this.defaultBotId) ?? this.listBots()[0]!;
  }

  listRooms(): MegrezRoomConfig[] {
    return Array.from(this.rooms.values());
  }

  isMainBot(botId?: string): boolean {
    return Boolean(botId && this.mainBotIds.includes(botId));
  }

  getPrimaryMainBotId(): string {
    return this.mainBotIds[0] ?? this.defaultBotId;
  }

  findBotByRef(ref: string): MegrezBotConfig | undefined {
    const q = ref.trim();
    if (!q) return undefined;
    const exact = this.bots.get(q);
    if (exact) return exact;
    const lower = q.toLowerCase();
    for (const b of this.bots.values()) {
      if (b.uuid?.trim().toLowerCase() === lower) return b;
      if (b.id.toLowerCase() === lower) return b;
      if (b.name.toLowerCase() === lower) return b;
      if (b.aliases?.some((a) => a.toLowerCase() === lower)) return b;
    }
    return undefined;
  }

  getBotLiveStatusDetail(botId: string): BotLiveStatusSnapshot {
    const dmKey = `dm:${botId}`;
    const activeTurns =
      typeof this.ctx.lifeline?.getBotActiveTurns === "function"
        ? this.ctx.lifeline.getBotActiveTurns(botId)
        : this.ctx.lifeline?.isBusy(dmKey)
          ? [
              {
                lifelineKey: dmKey,
                botId,
                substate: "think" as const,
                waitingApproval: false,
                startedAt: Date.now(),
              },
            ]
          : [];
    const activeSessions = activeTurns.map((t) => t.lifelineKey);
    const activeCount = activeTurns.length;
    const queuedCount =
      typeof this.ctx.lifeline?.getBotQueuedCount === "function"
        ? this.ctx.lifeline.getBotQueuedCount(botId)
        : (this.ctx.lifeline?.getQueueLength(dmKey) ?? 0);
    const substate =
      activeCount > 0
        ? aggregateExecutionSubstates(activeTurns.map((t) => t.substate))
        : null;
    const dmDoneAt =
      typeof this.ctx.lifeline?.getBotDmDoneAt === "function"
        ? this.ctx.lifeline.getBotDmDoneAt(botId)
        : 0;

    const approvalTurn = activeTurns.find((t) => t.waitingApproval);
    const unackedApproval =
      !approvalTurn && this.ctx.outbox?.store?.getLatestUnackedByKind
        ? this.ctx.outbox.store.getLatestUnackedByKind(botId, "approval")
        : null;
    const openWorks = this.coordination.listOpenWorksForBot(botId);
    const waitingAskWork = openWorks.find((w) => w.status === "waiting_ask");
    const blocked = this.blockedByBot.get(botId) ?? null;
    const lastError =
      typeof this.ctx.lifeline?.getBotLastError === "function"
        ? this.ctx.lifeline.getBotLastError(botId)
        : null;

    let status: BotDetailedStatus;
    let reason: string | undefined;

    if (approvalTurn || unackedApproval) {
      status = "waiting_approval";
      reason = approvalTurn?.approvalReason ?? unackedApproval?.title ?? undefined;
    } else if (waitingAskWork) {
      status = "waiting_ask";
      reason = waitingAskWork.question ?? undefined;
    } else if (blocked) {
      status = "blocked";
      reason = blocked.reason;
    } else if (lastError) {
      status = "error";
      reason = lastError.error;
    } else if (activeCount > 0) {
      status = "working";
    } else if (queuedCount > 0) {
      status = "queued";
    } else {
      status = "idle";
    }

    const primaryState = derivePrimaryState(status) as Exclude<
      BotLiveStatusSnapshot["primaryState"],
      "offline"
    >;
    const severity = deriveAttentionSeverity(status);

    return {
      status,
      primaryState,
      substate,
      activeCount,
      queuedCount,
      activeSessions,
      severity,
      ...(reason ? { reason } : {}),
      dmDoneAt,
      updatedAt: Date.now(),
    };
  }

  getBotLiveStatus(botId: string): BotDetailedStatus {
    return this.getBotLiveStatusDetail(botId).status;
  }

  getExtraPromptForBot(botId: string): string | undefined {
    return this.isMainBot(botId) ? MAIN_BOT_RULES : undefined;
  }

  getDisabledToolsForBot(botId: string): string[] {
    const disabled: string[] = [];
    if (!this.isMainBot(botId)) {
      disabled.push(...TEAM_ADMIN_TOOLS);
    }
    const bot = this.bots.get(botId);
    if (bot?.private) {
      disabled.push(
        "list_bots",
        "delegate_work",
        "ask_back",
        "answer_work",
        "cancel_work",
        "note_bot",
      );
    }
    return disabled;
  }

  consumePendingNotesForBot(
    botId: string,
  ): Array<{ source: string; text: string }> {
    const notes = this.coordination.consumeNotes(botId);
    if (notes.length === 0) return [];
    return notes.map((n) => {
      const fromName = this.bots.get(n.fromBotId)?.name ?? n.fromBotId;
      return {
        source: "bot-note",
        text: wrapSystemReminder(`[Silent FYI note from ${fromName}]: ${n.note}`),
      };
    });
  }

  private validateWorkspaceCwd(rawCwd?: unknown): string | undefined {
    const clean = optionalTrimmed(rawCwd);
    if (!clean) return undefined;
    const expanded = expandHomePath(clean);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(this.config.workspaceRoot, expanded);
    const relToWs = path.relative(this.config.workspaceRoot, resolved);
    if (relToWs.startsWith("..") || path.isAbsolute(relToWs)) {
      throw new Error(
        `Working folder must stay inside the team workspace (${this.config.workspaceRoot}).`,
      );
    }
    const relToHome = path.relative(resolveMegrezHome(), resolved);
    if (
      relToHome === "" ||
      relToHome.startsWith("sessions") ||
      relToHome.startsWith("memory") ||
      relToHome.startsWith("segment-notes")
    ) {
      throw new Error(
        "Working folder cannot point to Megrez internal data directories.",
      );
    }
    mkdirSync(resolved, { recursive: true });
    return resolved;
  }

  private slugifyBotId(name: string): string {
    const ascii = name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32);
    const base = ascii || `bot-${randomUUID().slice(0, 6)}`;
    if (!this.bots.has(base)) return base;
    for (let i = 2; i < 100; i++) {
      const cand = `${base}-${i}`;
      if (!this.bots.has(cand)) return cand;
    }
    return `${base}-${randomUUID().slice(0, 4)}`;
  }

  // ── Inbox Tracking & Canonical Route Helpers ──

  private parseOriginRoute(lifelineKey: string): {
    platform: string;
    channelId: string;
    roomId?: string;
    isGroup: boolean;
  } {
    if (lifelineKey.startsWith("group:")) {
      const parts = lifelineKey.slice("group:".length).split(":");
      if (parts.length >= 3) {
        const platform = parts[0]!;
        const channelId = parts.slice(1, -1).join(":");
        return {
          platform,
          channelId,
          roomId: `${platform}:${channelId}`,
          isGroup: true,
        };
      }
      return { platform: "team", channelId: lifelineKey, isGroup: true };
    }
    if (lifelineKey.startsWith("room:")) {
      const rest = lifelineKey.slice("room:".length);
      const lastColon = rest.lastIndexOf(":");
      const roomId = lastColon > 0 ? rest.slice(0, lastColon) : rest;
      return { platform: "team", channelId: roomId, roomId, isGroup: true };
    }
    return { platform: "team", channelId: lifelineKey, isGroup: false };
  }

  trackWorkInboxMessage(
    workId: string,
    lifelineKey: string,
    messageId: string,
  ): void {
    const list = this.pendingInboxByWork.get(workId) ?? [];
    list.push({ lifelineKey, messageId });
    this.pendingInboxByWork.set(workId, list);
  }

  async retractWorkInboxMessages(workId: string): Promise<number> {
    const entries = this.pendingInboxByWork.get(workId);
    if (!entries || entries.length === 0) return 0;
    this.pendingInboxByWork.delete(workId);
    let removed = 0;
    for (const entry of entries) {
      const res = await this.ctx.lifeline
        .removeInboxMessage(entry.lifelineKey, entry.messageId)
        .catch(() => ({ removed: false }));
      if (res.removed) removed += 1;
    }
    return removed;
  }

  async deliverToCaller(opts: {
    work: DelegatedWorkRecord;
    fromBotId: string;
    fromBotName: string;
    input: string;
    steerIfBusy?: boolean;
  }): Promise<"steered" | "turn" | "skipped"> {
    const caller = this.bots.get(opts.work.callerBotId);
    if (!caller) return "skipped";
    const route = this.parseOriginRoute(opts.work.callerLifelineKey);

    // For busy DM callers, inject directly at the next step boundary via Mizar's unified inbox
    // so ask_back / completed results never stall behind pendingQueues.
    // Group callers keep sendTurn() so outbound IM pushback runs cleanly on completion.
    if (
      opts.steerIfBusy !== false &&
      !route.isGroup &&
      this.ctx.lifeline.isBusy(opts.work.callerLifelineKey)
    ) {
      const steered = await this.ctx.lifeline
        .steer(opts.work.callerLifelineKey, wrapSystemReminder(opts.input), {
          platform: "team",
          origin: "peer",
          kind: "system-reminder",
          source: "delegation",
          fromBotId: opts.fromBotId,
          workId: opts.work.id,
        })
        .catch(() => ({ accepted: false, messageId: undefined }));
      if (steered.accepted) {
        if (steered.messageId) {
          this.trackWorkInboxMessage(
            opts.work.id,
            opts.work.callerLifelineKey,
            steered.messageId,
          );
        }
        return "steered";
      }
    }

    const res = await this.ctx.lifeline.sendTurn({
      lifelineKey: opts.work.callerLifelineKey,
      bot: caller,
      isMainBot: this.isMainBot(caller.id),
      isGroup: route.isGroup,
      roomId: route.roomId,
      platform: route.platform,
      channelId: route.channelId,
      userId: opts.fromBotId,
      userName: opts.fromBotName,
      isOwner: true,
      triggerSource: "peer",
      injectAsSystemReminder: true,
      systemReminderSource: "delegation",
      input: opts.input,
      extraPromptSection: this.getExtraPromptForBot(caller.id),
      disabledTools: this.getDisabledToolsForBot(caller.id),
      preTurnNotices: this.consumePendingNotesForBot(caller.id),
    });

    const replyText = (res.text ?? "").trim();
    if (
      replyText &&
      !replyText.includes("[PASS]") &&
      opts.work.callerLifelineKey.startsWith("group:") &&
      route.platform !== "team" &&
      route.channelId
    ) {
      const adapterBot = this.ctx.bots.find(
        (b) => b.platform === route.platform && b.isActive,
      );
      if (adapterBot) {
        await adapterBot
          .sendMessage(route.channelId, replyText)
          .catch(() => undefined);
      }
    }
    return "turn";
  }

  private async pushDirectToOriginGroup(
    work: DelegatedWorkRecord,
    text: string,
  ): Promise<boolean> {
    const clean = text.trim();
    if (!clean || clean.includes("[PASS]")) return false;
    if (!work.callerLifelineKey.startsWith("group:")) return false;
    const route = this.parseOriginRoute(work.callerLifelineKey);
    if (route.platform === "team" || !route.channelId) return false;
    const adapterBot = this.ctx.bots.find(
      (b) => b.platform === route.platform && b.isActive,
    );
    if (!adapterBot) return false;
    await adapterBot.sendMessage(route.channelId, clean).catch(() => undefined);
    return true;
  }

  // ── Delegation Execution ──

  private dispatchDelegatedWork(work: DelegatedWorkRecord, promptText: string): void {
    const callee = this.bots.get(work.calleeBotId);
    if (!callee) return;
    const dmKey = `dm:${callee.id}`;

    void (async () => {
      this.activeDelegatedWorkByBot.set(callee.id, work.id);
      try {
        const res = await this.ctx.lifeline.sendTurn({
          lifelineKey: dmKey,
          bot: callee,
          isMainBot: this.isMainBot(callee.id),
          isGroup: false,
          platform: "team",
          channelId: dmKey,
          userId: work.callerBotId,
          userName: this.bots.get(work.callerBotId)?.name ?? work.callerBotId,
          isOwner: true,
          triggerSource: "peer",
          injectAsSystemReminder: true,
          systemReminderSource: "delegation",
          delegationDepth: 1,
          input: promptText,
          extraPromptSection: this.getExtraPromptForBot(callee.id),
          disabledTools: this.getDisabledToolsForBot(callee.id),
          preTurnNotices: this.consumePendingNotesForBot(callee.id),
          delegatedWorkId: work.id,
        });

        // If worker called ask_back() or was cancelled while running, do not overwrite status!
        const latest = this.coordination.getWork(work.id);
        if (!latest || latest.status !== "open") return;

        const settled = res.error
          ? this.coordination.settleWork(work.id, "failed", res.error)
          : this.coordination.settleWork(
              work.id,
              "completed",
              res.text || "(completed)",
            );

        if (settled.settled && settled.batchCompleted && settled.work) {
          this.pendingInboxByWork.delete(settled.work.id);
          if (settled.work.deliverTo === "user") {
            const pushed = await this.pushDirectToOriginGroup(
              settled.work,
              settled.work.resultText ?? "",
            );
            if (!pushed) {
              await this.reportBackToCaller(settled.work, settled.batchWorks);
            }
          } else {
            await this.reportBackToCaller(settled.work, settled.batchWorks);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const settled = this.coordination.settleWork(work.id, "failed", msg);
        if (settled.settled && settled.batchCompleted && settled.work) {
          this.pendingInboxByWork.delete(settled.work.id);
          await this.reportBackToCaller(settled.work, settled.batchWorks);
        }
      } finally {
        if (this.activeDelegatedWorkByBot.get(callee.id) === work.id) {
          this.activeDelegatedWorkByBot.delete(callee.id);
        }
      }
    })();
  }

  private async reportBackToCaller(
    work: DelegatedWorkRecord,
    batchWorks: DelegatedWorkRecord[],
  ): Promise<void> {
    const callee = this.bots.get(work.calleeBotId);
    const summaryLines = batchWorks.map((w) => {
      const name = this.bots.get(w.calleeBotId)?.name ?? w.calleeBotId;
      return `[${w.id}] ${name} (${w.status}):\n${w.resultText ?? "(no output)"}`;
    });

    await this.deliverToCaller({
      work,
      fromBotId: callee?.id ?? work.calleeBotId,
      fromBotName: callee?.name ?? work.calleeBotId,
      input: `[Delegated work completed]\n\n${summaryLines.join("\n\n---\n\n")}`,
      steerIfBusy: true,
    });
  }

  // ── Mizar Team Tools Registration ──

  private async registerTeamTools(): Promise<void> {
    await registerTeamTools({
      ctx: this.ctx,
      bots: this.bots,
      coordination: this.coordination,
      activeDelegatedWorkByBot: this.activeDelegatedWorkByBot,
      defaultBotId: this.defaultBotId,
      isMainBot: (id) => this.isMainBot(id),
      getPrimaryMainBotId: () => this.getPrimaryMainBotId(),
      findBotByRef: (ref) => this.findBotByRef(ref),
      getBotLiveStatus: (id) => this.getBotLiveStatus(id),
      getExtraPromptForBot: (id) => this.getExtraPromptForBot(id),
      getDisabledToolsForBot: (id) => this.getDisabledToolsForBot(id),
      consumePendingNotesForBot: (id) => this.consumePendingNotesForBot(id),
      validateWorkspaceCwd: (cwd) => this.validateWorkspaceCwd(cwd),
      slugifyBotId: (name) => this.slugifyBotId(name),
      dispatchDelegatedWork: (w, p) => this.dispatchDelegatedWork(w, p),
      deliverToCaller: (opts) => this.deliverToCaller(opts),
      trackWorkInboxMessage: (workId, lifelineKey, messageId) =>
        this.trackWorkInboxMessage(workId, lifelineKey, messageId),
      retractWorkInboxMessages: (workId) => this.retractWorkInboxMessages(workId),
    });
  }
}
