import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import type { Context } from "cordis";

import { Logger, Service } from "./runtime.js";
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
import { removeBotBundle } from "./bot-bundle.js";
import { CoordinationStore, type DelegatedWorkRecord } from "./coordination.js";
import { wrapSystemReminder } from "./delegation.js";
import { hasValidChiefAppointment, isAppointedChief } from "./hooks.js";
import { deleteSoul, readSoul, writeSoul } from "./identity/soul.js";
import { receiveWork, recoverWork } from "./work/receive.js";
import type { WorkEvent } from "./work/protocol.js";
import {
  registerTeamTools,
  runWorkCommand,
  type TeamToolsHost,
  type WorkCommand,
} from "./team-tools.js";

const logger = new Logger("megrez:team");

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
  "  - **delegate_work(to, goal, deliver_to?)**: tracked async Call & Return for concrete tasks or specific questions. Use explicit bot@host for Bots on another host (cross-host delegation must use Work, never peer send_message); local Bot names/IDs stay supported. Write a self-contained goal (objective, relevant paths/context, constraints, expected output). Use deliver_to='user' only when the worker should reply straight to the originating group chat. NEVER delegate thanks, acknowledgements, or \"收到/待命\". After delegating, tell the user briefly and end your turn — results arrive automatically; NEVER poll list_bots().",
  "  - **note_bot(to, note, mode?)**: lightweight one-way message without work-ID tracking. Use mode='silent' (default) for zero-wake FYIs read on the target's next turn; mode='steer' injects live only into a busy Bot and returns an error without writing a note or waking when the target is idle, unsupported, or unconfirmed; mode='wake' steers a busy Bot when supported, wakes an independent next turn only on explicit non-execution, and never retries an unconfirmed steer.",
  "  - **ask_back(question, work_id?)**: ONLY when genuinely blocked on a decision or missing info before completing delegated work — yields your turn until answered. For minor ambiguity, pick the safest assumption, finish, and state the assumption briefly.",
  "  - **answer_work(work_id, attempt_id, answer)**: resumes a Bot waiting on ask_back() using the exact work and attempt ids from the Ask-Back message.",
  "  - **cancel_work(work_id, attempt_id, reason?)**: cancels the exact delegated work attempt and retracts its pending inbox steers without stopping the worker's unrelated turns; use stop_bot() only for emergency interruption of a Bot's current turn, not for one delegated work and not as a queue clear.",
  "- Incoming team messages:",
  "  - `[Delegated Work #W... from ...]`: do NOT narrate plans or progress chatter — run tools silently and return the concise deliverable (or `[PASS]` if nothing needs telling the user).",
  "  - `[Live Steer from ...]`: mid-turn inbox update from a teammate — fold it into your current step without restarting from scratch.",
  "  - `[Ask-Back on Work #W... from ...]`: answer promptly with `answer_work(work_id, attempt_id, answer)` using the exact attempt id from the message if you can decide, or ask the user only if it requires human approval.",
  "  - `[Delegated work completed]`: synthesize the result clearly for the user without dumping raw internal work IDs unless helpful.",
  "- Never read or interfere with Private Bots, and never bypass workspace or permission boundaries.",
  "</team_rules>",
].join("\n");

const CHIEF_BOT_RULES = [
  "## You are the Chief appointed by the Control Plane",
  "- Handle quick lookups and small fixes directly; delegate multi-step specialized work via delegate_work().",
  "- When ongoing work merits a specialist, call list_bots() first to avoid duplicates, then create_bot() with a short name, role label, and concrete instructions. Report the Bot's exact name in one line.",
  "- Use update_bot() to refine a non-private Bot's name, role, instructions, model, or working folder when asked.",
  "- Use stop_bot() only for emergency interruption of a runaway non-private Bot's current turn; it does not clear queued turns and is distinct from cancelling a specific delegated work attempt with cancel_work(work_id, attempt_id, reason?).",
  "- Never take over another Bot's work to circumvent its folder sandbox or privacy rules; report blockers to the user instead.",
  "- Only the human user may delete Bots or access Private Bots. Your authority is the current Control Plane appointment and is checked on every action.",
].join("\n");

function botMetadata({ identity, personality, ...bot }: MegrezBotConfig & { identity?: unknown; personality?: unknown }): MegrezBotConfig {
  return bot;
}

function normalizeBotRecord(
  bot: MegrezBotConfig & { identity?: unknown; personality?: unknown },
): { clean: MegrezBotConfig; changed: boolean } {
  const normalized = normalizeProviderModel(bot.provider, bot.model);
  const clean: MegrezBotConfig = {
    ...botMetadata(bot),
    ...(normalized.provider ? { provider: normalized.provider } : { provider: undefined }),
    ...(normalized.model ? { model: normalized.model } : { model: undefined }),
  };
  const changed =
    bot.identity !== undefined ||
    bot.personality !== undefined ||
    normalized.provider !== bot.provider ||
    normalized.model !== bot.model;
  return { clean, changed };
}

const REGISTRY_STATE_ID = "__megrez_registry_initialized__";

const RESERVED_BOT_IDS = new Set([
  REGISTRY_STATE_ID.toLowerCase(),
  "owner",
  "system",
  "user",
  "all",
  "me",
  "__proto__",
  "constructor",
  "prototype",
]);

interface BotFileState {
  createdCwd: string | null;
  previousSoul: string | null;
  soulWritten: boolean;
}

function validateBotId(raw: string | undefined): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id || id === "." || id === ".." || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error("Invalid bot id");
  }
  if (RESERVED_BOT_IDS.has(id.toLowerCase())) {
    throw new Error(`Bot id "${id}" is reserved.`);
  }
  return id;
}

export interface TeamServiceConfig {
  bots?: MegrezBotConfig[];
  defaultBotId?: string;
  rooms?: MegrezRoomConfig[];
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
    optional: ["federation", "health", "outbox"],
  };

  readonly coordination: CoordinationStore;
  private readonly bots = new Map<string, MegrezBotConfig>();
  private readonly rooms = new Map<string, MegrezRoomConfig>();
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
  private workRecoveryPromise: Promise<void> | null = null;
  private workRuntimeCtx: Context | null = null;
  private stopped = false;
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
    const persistedRows = this.coordination.listPersistedBots<Record<string, unknown>>();
    let registryInitialized = false;
    const persistedBots: MegrezBotConfig[] = [];
    for (const row of persistedRows) {
      if (!row || typeof row !== "object") continue;
      if ((row as { registryInitialized?: unknown }).registryInitialized === true) {
        registryInitialized = true;
        continue;
      }
      if (typeof (row as { id?: unknown }).id === "string" && (row as { id: string }).id.trim()) {
        persistedBots.push(row as unknown as MegrezBotConfig);
      }
    }
    if (registryInitialized || persistedBots.length > 0) {
      for (const persisted of persistedBots) {
        const { clean, changed } = normalizeBotRecord(persisted);
        this.bots.set(clean.id, clean);
        if (changed) {
          this.coordination.upsertPersistedBot(
            clean.id,
            clean as unknown as Record<string, unknown>,
          );
        }
      }
      if (!registryInitialized) {
        this.coordination.upsertPersistedBot(REGISTRY_STATE_ID, { registryInitialized: true });
      }
    } else {
      for (const b of configuredBots) {
        const { clean } = normalizeBotRecord(b);
        this.bots.set(clean.id, clean);
      }
    }

    for (const [id, b] of Array.from(this.bots.entries())) {
      const uuid = b.uuid?.trim();
      if (!uuid) {
        const withUuid: MegrezBotConfig = { ...b, uuid: randomUUID() };
        this.bots.set(id, withUuid);
        this.coordination.upsertPersistedBot(
          id,
          withUuid as unknown as Record<string, unknown>,
        );
      } else if (!registryInitialized && persistedBots.length === 0) {
        this.coordination.upsertPersistedBot(
          id,
          b as unknown as Record<string, unknown>,
        );
      }
    }
    if (!registryInitialized && persistedBots.length === 0) {
      this.coordination.upsertPersistedBot(REGISTRY_STATE_ID, { registryInitialized: true });
    }

    for (const r of config.rooms ?? []) {
      this.rooms.set(r.id, r);
    }

    this.defaultBotId =
      (config.defaultBotId && this.bots.has(config.defaultBotId)
        ? config.defaultBotId
        : undefined) ??
      Array.from(this.bots.values()).find((b) => !b.private)?.id ??
      Array.from(this.bots.keys())[0] ??
      "";
  }

  protected async start(): Promise<void> {
    this.stopped = false;
    this.workRecoveryPromise = null;
    this.workRuntimeCtx = null;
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
    this.ctx.inject(["team", "federation", "lifeline"], (readyCtx) => {
      if (this.stopped) return;
      this.workRuntimeCtx = readyCtx;
      readyCtx.effect(() => () => {
        if (this.workRuntimeCtx === readyCtx) this.workRuntimeCtx = null;
      });
      if (!this.workRecoveryPromise) {
        void this.startWorkRecovery(readyCtx);
      }
    });
    reporter?.ok(`bots=${this.bots.size} chief=${this.chiefBotId() ?? "vacant"}`);
  }

  protected async stop(): Promise<void> {
    this.stopped = true;
    const recovery = this.workRecoveryPromise;
    this.workRecoveryPromise = null;
    this.workRuntimeCtx = null;
    if (recovery) await recovery;
    for (const off of this.statusUnsubs.splice(0)) off();
    this.statusSubscriptionsReady = false;
    this.coordination.close();
  }

  private ensureStatusSubscriptions(): void {
    if (this.statusSubscriptionsReady) return;
    this.statusSubscriptionsReady = true;

    this.statusUnsubs.push(
      this.coordination.onWorkChange((work) => {
        if (!this.isRemoteOrigin(work)) {
          this.notifyBotStatusMaybeChanged(work.calleeBotId);
        }
        if (this.isRemoteOrigin(work) || this.isRemoteExecutor(work)) {
          this.scheduleWorkSync();
        }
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

  private findBotNameConflict(name: string, excludeId?: string): MegrezBotConfig | undefined {
    const key = name.trim().toLowerCase();
    return Array.from(this.bots.values()).find(
      (b) => b.id !== excludeId && (b.name ?? "").trim().toLowerCase() === key,
    );
  }

  private allocateBotUuid(): string {
    const used = new Set(
      Array.from(this.bots.values())
        .map((b) => b.uuid?.trim().toLowerCase() ?? "")
        .filter(Boolean),
    );
    for (;;) {
      const uuid = randomUUID();
      if (!used.has(uuid.toLowerCase())) return uuid;
    }
  }

  private writeBotFiles(
    bot: MegrezBotConfig,
    soul: string | undefined,
    state: BotFileState,
  ): void {
    if (bot.cwd) {
      const existed = existsSync(bot.cwd);
      mkdirSync(bot.cwd, { recursive: true });
      if (!existed) state.createdCwd = bot.cwd;
    }
    if (soul !== undefined) {
      state.previousSoul = readSoul(bot.id);
      writeSoul(bot.id, soul);
      state.soulWritten = true;
    }
  }

  private restoreBotFiles(id: string, state: BotFileState): void {
    if (state.soulWritten) {
      if (state.previousSoul === null) deleteSoul(id);
      else writeSoul(id, state.previousSoul);
    }
    if (state.createdCwd) {
      rmSync(state.createdCwd, { recursive: true, force: true });
    }
  }

  private persistBotRecord(
    bot: MegrezBotConfig,
    soul: string | undefined,
    state: BotFileState,
  ): void {
    try {
      this.writeBotFiles(bot, soul, state);
      this.coordination.upsertPersistedBot(bot.id, bot);
    } catch (err) {
      this.restoreBotFiles(bot.id, state);
      throw err;
    }
  }

  createBotDirect(bot: MegrezBotConfig, soul?: string): MegrezBotConfig {
    const id = validateBotId(bot.id);
    if (this.bots.has(id)) {
      throw new Error(`Bot "${id}" already exists.`);
    }
    const name = bot.name?.trim() || id;
    const conflict = this.findBotNameConflict(name);
    if (conflict) {
      throw new Error(`Bot name "${name}" already exists (id=${conflict.id}).`);
    }
    const { clean: normalized } = normalizeBotRecord({ ...bot, id, name });
    const clean: MegrezBotConfig = {
      ...normalized,
      id,
      uuid: this.allocateBotUuid(),
      name,
    };
    const state: BotFileState = {
      createdCwd: null,
      previousSoul: null,
      soulWritten: false,
    };
    this.persistBotRecord(clean, soul, state);
    this.bots.set(clean.id, clean);
    return clean;
  }

  upsertBotDirect(bot: MegrezBotConfig, soul?: string): MegrezBotConfig {
    const id = validateBotId(bot.id);
    const existing = this.bots.get(id);
    if (!existing) {
      throw new Error(`Bot "${id}" not found.`);
    }
    const name = bot.name?.trim() || existing.name;
    const conflict = this.findBotNameConflict(name, id);
    if (conflict) {
      throw new Error(`Bot name "${name}" already exists (id=${conflict.id}).`);
    }
    const { clean: normalized } = normalizeBotRecord({ ...existing, ...bot, id, name });
    const clean: MegrezBotConfig = {
      ...normalized,
      id,
      uuid: existing.uuid?.trim() || this.allocateBotUuid(),
      name,
    };
    const state: BotFileState = {
      createdCwd: null,
      previousSoul: null,
      soulWritten: false,
    };
    this.persistBotRecord(clean, soul, state);
    this.bots.set(clean.id, clean);
    return clean;
  }

  removeBotDirect(id: string): boolean {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId || RESERVED_BOT_IDS.has(cleanId.toLowerCase())) return false;
    if (cleanId === "." || cleanId === ".." || /[\\/]/.test(cleanId)) return false;
    const persisted = this.coordination.deletePersistedBot(cleanId);
    const existed = this.bots.delete(cleanId);
    this.blockedByBot.delete(cleanId);
    this.lastStatusByBot.delete(cleanId);
    if (!existed && !persisted) return false;
    removeBotBundle(cleanId);
    deleteSoul(cleanId);
    return true;
  }

  getDefaultBot(): MegrezBotConfig {
    return (
      this.bots.get(this.defaultBotId) ??
      this.listBots().find((b) => !b.private) ??
      this.listBots()[0]!
    );
  }

  listRooms(): MegrezRoomConfig[] {
    return Array.from(this.rooms.values());
  }

  private chiefBotId(): string | undefined {
    const federation = this.ctx.federation;
    if (!federation) return undefined;
    const hostId = federation.hostId?.trim();
    if (!hostId) return undefined;
    const appointment = {
      activeButlerAddress: federation.activeButlerAddress,
      activeButlerUuid: federation.activeButlerUuid,
      butlerEpoch: federation.butlerEpoch,
    };
    if (!hasValidChiefAppointment(appointment)) return undefined;
    for (const bot of this.bots.values()) {
      if (isAppointedChief(`${bot.id}@${hostId}`, bot.uuid, appointment)) {
        return bot.id;
      }
    }
    return undefined;
  }

  isMainBot(botId?: string): boolean {
    if (!botId || !this.bots.has(botId)) return false;
    return this.chiefBotId() === botId;
  }

  getPrimaryMainBotId(): string {
    return this.chiefBotId() ?? "";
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
    return this.isMainBot(botId) ? CHIEF_BOT_RULES : undefined;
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
    accountId?: string;
    channelId: string;
    speaker?: string;
    botId?: string;
    roomId?: string;
    isGroup: boolean;
  } {
    if (lifelineKey.startsWith("group:")) {
      const parts = lifelineKey.slice("group:".length).split(":");
      if (parts.length >= 2) {
        const botId = parts.at(-1) ?? "";
        let end = parts.length - 1;
        let speaker: string | undefined;
        if (end >= 1 && (parts[end - 1] ?? "").startsWith("speaker=")) {
          speaker = (parts[end - 1] ?? "").slice("speaker=".length);
          end -= 1;
        }
        const platform = parts[0] ?? "";
        const accountId = parts[1] ?? "";
        const channelId = end > 2 ? parts.slice(2, end).join(":") : "";
        if (platform && botId) {
          return {
            platform,
            accountId,
            channelId,
            ...(speaker !== undefined ? { speaker } : {}),
            botId,
            roomId: `${platform}:${accountId}:${channelId}`,
            isGroup: true,
          };
        }
      }
      return { platform: "team", channelId: lifelineKey, isGroup: true };
    }
    if (lifelineKey.startsWith("room:fed:")) {
      const rest = lifelineKey.slice("room:fed:".length);
      const lastColon = rest.lastIndexOf(":");
      const roomId = lastColon > 0 ? rest.slice(0, lastColon) : "";
      const botId = lastColon > 0 ? rest.slice(lastColon + 1) : "";
      if (roomId && botId) {
        return {
          platform: "federation",
          accountId: this.ctx.federation?.hostId,
          channelId: roomId,
          botId,
          roomId: `fed:${roomId}`,
          isGroup: true,
        };
      }
      return { platform: "federation", channelId: lifelineKey, isGroup: true };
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
    resultAttemptId?: string;
  }): Promise<"steered" | "turn" | "skipped" | "unconfirmed"> {
    if (this.isRemoteExecutor(opts.work)) {
      this.scheduleWorkSync();
      return "unconfirmed";
    }
    const { caller, calleeId } = this.resolveLocalCallerAndPeer(opts.work);
    if (opts.fromBotId !== calleeId) {
      throw new Error(
        `Delegated work ${opts.work.id} reporter mismatch: expected "${calleeId}", got "${opts.fromBotId}".`,
      );
    }
    const federatedRoom = this.isFederatedRoomWork(opts.work);
    if (federatedRoom) {
      await this.validateFederatedRoomReply(opts.work, caller);
    }
    if (opts.work.callerLifelineKey.startsWith("cli-work:")) return "turn";
    const route = this.parseOriginRoute(opts.work.callerLifelineKey);

    // For busy DM callers, inject directly at the next step boundary via Mizar's unified inbox
    // so ask_back / completed results never stall behind pendingQueues.
    // Group callers keep sendTurn() so outbound IM pushback runs cleanly on completion.
    if (
      opts.steerIfBusy !== false &&
      !route.isGroup &&
      this.ctx.lifeline.isBusy(opts.work.callerLifelineKey)
    ) {
      let steered: { accepted: boolean; messageId?: string; reason?: string };
      try {
        steered = await this.ctx.lifeline.steer(
          opts.work.callerLifelineKey,
          wrapSystemReminder(opts.input),
          {
            platform: "team",
            origin: "peer",
            kind: "system-reminder",
            source: "delegation",
            fromBotId: opts.fromBotId,
            workId: opts.work.id,
          },
        );
      } catch (err) {
        logger.warn(
          `Steer for work ${opts.work.id} is unconfirmed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return "unconfirmed";
      }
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
      const steerReason = steered.reason;
      if (
        steerReason !== "idle" &&
        steerReason !== "unsupported" &&
        steerReason !== "attachments" &&
        steerReason !== "rejected"
      ) {
        logger.warn(
          `Steer for work ${opts.work.id} is unconfirmed: reason=${String(steerReason ?? "missing")}`,
        );
        return "unconfirmed";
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
      isOwner: false,
      triggerSource: "peer",
      injectAsSystemReminder: true,
      systemReminderSource: "delegation",
      input: opts.input,
      extraPromptSection: this.getExtraPromptForBot(caller.id),
      disabledTools: this.getDisabledToolsForBot(caller.id),
      preTurnNotices: this.consumePendingNotesForBot(caller.id),
    });

    if (res.error) {
      if (opts.resultAttemptId) {
        throw new Error(
          `Caller turn for settled work ${opts.work.id} failed: ${res.error}`,
        );
      }
      return "unconfirmed";
    }
    const replyText = (res.text ?? "").trim();
    if (federatedRoom) {
      if (!replyText || replyText.includes("[PASS]")) {
        throw new Error(
          `Federated room work ${opts.work.id} caller reply is empty or [PASS]; refusing to confirm delivery.`,
        );
      }
      if (opts.resultAttemptId) {
        const published = await this.publishWorkReportToOrigin(
          opts.work,
          opts.resultAttemptId,
          replyText,
        );
        if (!published) {
          throw new Error(
            `Federated room work ${opts.work.id} result reply was not published.`,
          );
        }
      } else {
        const outcome = await this.publishWorkQuestionToOrigin(
          opts.work,
          replyText,
        );
        if (outcome !== "sent") {
          throw new Error(
            `Federated room work ${opts.work.id} question reply was not published (${outcome}).`,
          );
        }
      }
      return "turn";
    }
    if (replyText && !replyText.includes("[PASS]") && opts.work.replyTarget) {
      if (opts.resultAttemptId) {
        await this.publishWorkReportToOrigin(
          opts.work,
          opts.resultAttemptId,
          replyText,
        );
      } else {
        const outcome = await this.publishWorkQuestionToOrigin(
          opts.work,
          replyText,
        );
        if (outcome === "skipped") return "skipped";
        if (outcome === "unconfirmed") return "unconfirmed";
      }
    }
    return "turn";
  }

  private isRemoteOrigin(work: DelegatedWorkRecord): boolean {
    return work.remoteRole === "origin";
  }

  private isRemoteExecutor(work: DelegatedWorkRecord): boolean {
    return work.remoteRole === "executor";
  }

  private isFederatedRoomWork(work: DelegatedWorkRecord): boolean {
    return (
      work.callerLifelineKey.startsWith("room:fed:") ||
      work.replyTarget?.platform === "federation"
    );
  }

  private async validateFederatedRoomReply(
    work: DelegatedWorkRecord,
    caller: MegrezBotConfig,
  ): Promise<{ roomId: string; hostId: string }> {
    const target = work.replyTarget;
    if (!target || target.platform !== "federation") {
      throw new Error(`Work ${work.id} federated room replyTarget is invalid.`);
    }
    const roomId = typeof target.channelId === "string" ? target.channelId : "";
    if (!roomId) {
      throw new Error(`Work ${work.id} federated room target channel is missing.`);
    }
    if (work.callerLifelineKey !== `room:fed:${roomId}:${caller.id}`) {
      throw new Error(
        `Work ${work.id} federated room key does not exactly match the caller.`,
      );
    }
    if (work.callerBotId !== caller.id) {
      throw new Error(`Work ${work.id} caller identity does not match.`);
    }
    if (caller.private) {
      throw new Error(
        `Work ${work.id} caller Bot "${caller.id}" is private and cannot reply to a federated room.`,
      );
    }
    const federation = this.ctx.federation;
    if (!federation) {
      throw new Error("Federation service unavailable for federated room reply.");
    }
    const hostId = typeof federation.hostId === "string" ? federation.hostId.trim() : "";
    if (!hostId) {
      throw new Error("Federation host id is unavailable for federated room reply.");
    }
    const targetAccountId =
      typeof target.accountId === "string" ? target.accountId.trim() : "";
    if (targetAccountId !== hostId) {
      throw new Error(
        `Work ${work.id} federated room target host does not match "${hostId}".`,
      );
    }
    const callerHost =
      typeof work.callerHost === "string" ? work.callerHost.trim() : "";
    if (callerHost && callerHost.toLowerCase() !== hostId.toLowerCase()) {
      throw new Error(`Work ${work.id} caller host does not match "${hostId}".`);
    }
    const room = await federation.getRoom(roomId);
    const currentCaller = this.resolveWorkBot(work, "caller");
    if (currentCaller.id !== caller.id || currentCaller.private) {
      throw new Error(
        `Work ${work.id} caller identity changed before federated room reply.`,
      );
    }
    const currentHostId =
      typeof this.ctx.federation?.hostId === "string"
        ? this.ctx.federation.hostId.trim()
        : "";
    if (currentHostId !== hostId) {
      throw new Error(
        `Work ${work.id} federation host changed before federated room reply.`,
      );
    }
    if (!room) {
      throw new Error(`Federated room "${roomId}" is unavailable.`);
    }
    const member = `${caller.id}@${hostId}`;
    const included =
      Array.isArray(room.members) &&
      room.members.some(
        (m) => typeof m === "string" && m.trim().toLowerCase() === member.toLowerCase(),
      );
    if (!included) {
      throw new Error(
        `Bot "${member}" is no longer a member of federated room "${roomId}".`,
      );
    }
    return { roomId, hostId };
  }

  private async publishFederatedWorkReply(
    work: DelegatedWorkRecord,
    caller: MegrezBotConfig,
    phase: "question" | "result",
    attemptId: string,
    text: string,
  ): Promise<number> {
    const { roomId } = await this.validateFederatedRoomReply(work, caller);
    const federation = this.ctx.federation;
    if (!federation) {
      throw new Error("Federation service unavailable for federated room reply.");
    }
    const callerUuid = work.callerUuid?.trim() ?? "";
    if (!callerUuid) {
      throw new Error(`Work ${work.id} caller UUID binding is missing.`);
    }
    const seq = await federation.publishWorkReply({
      roomId,
      callerBotId: caller.id,
      callerUuid,
      workId: work.id,
      attemptId,
      phase,
      text,
    });
    if (!Number.isInteger(seq) || seq <= 0) {
      throw new Error(
        `Federated room ${phase} reply for ${work.id} attempt ${attemptId} did not return a valid room seq.`,
      );
    }
    return seq;
  }

  private resolveLocalCallerAndPeer(work: DelegatedWorkRecord): {
    caller: MegrezBotConfig;
    calleeId: string;
    calleeName: string;
  } {
    if (this.isRemoteExecutor(work)) {
      throw new Error(`Work ${work.id} is an executor projection and has no local origin caller.`);
    }
    const caller = this.resolveWorkBot(work, "caller");
    if (this.isRemoteOrigin(work)) {
      const peerUuid = typeof work.calleeUuid === "string" ? work.calleeUuid.trim() : "";
      if (!peerUuid) {
        throw new Error(`Work ${work.id} remote peer UUID binding is missing.`);
      }
      return {
        caller,
        calleeId: work.calleeBotId,
        calleeName: work.calleeBotId,
      };
    }
    const callee = this.resolveWorkBot(work, "callee");
    return {
      caller,
      calleeId: callee.id,
      calleeName: callee.name || callee.id,
    };
  }

  private resolveWorkBot(
    work: DelegatedWorkRecord,
    role: "caller" | "callee",
  ): MegrezBotConfig {
    const botId = role === "caller" ? work.callerBotId : work.calleeBotId;
    const boundUuid = role === "caller" ? work.callerUuid : work.calleeUuid;
    const expected =
      typeof boundUuid === "string" ? boundUuid.trim().toLowerCase() : "";
    if (!expected) {
      throw new Error(`Work ${work.id} ${role} UUID binding is missing.`);
    }
    const bot = this.bots.get(botId);
    if (!bot) {
      throw new Error(
        `Work ${work.id} ${role} bot "${botId}" is not registered.`,
      );
    }
    const actual = typeof bot.uuid === "string" ? bot.uuid.trim().toLowerCase() : "";
    if (!actual || actual !== expected) {
      throw new Error(
        `Work ${work.id} ${role} bot "${botId}" UUID does not match the bound identity.`,
      );
    }
    return bot;
  }

  private resolveWorkParties(work: DelegatedWorkRecord): {
    caller: MegrezBotConfig;
    callee: MegrezBotConfig;
  } {
    return {
      caller: this.resolveWorkBot(work, "caller"),
      callee: this.resolveWorkBot(work, "callee"),
    };
  }

  private resolveReplyTarget(work: DelegatedWorkRecord): {
    platform: string;
    accountId: string;
    channelId: string;
  } | null {
    const target = work.replyTarget;
    if (!target) return null;
    const platform =
      typeof target.platform === "string" ? target.platform.trim() : "";
    const accountId =
      typeof target.accountId === "string" ? target.accountId.trim() : "";
    const channelId =
      typeof target.channelId === "string" ? target.channelId.trim() : "";
    if (!platform || !accountId || !channelId) {
      throw new Error(`Work ${work.id} replyTarget is incomplete.`);
    }
    if (platform === "team") return null;
    return { platform, accountId, channelId };
  }

  private workDeliveryOutcome(
    record: { imStatus?: string | null; imError?: string | null } | null | undefined,
  ): "sent" | "failed" | "unconfirmed" {
    if (!record) return "unconfirmed";
    if (record.imStatus === "sent") return "sent";
    if (record.imStatus === "failed") return "failed";
    return "unconfirmed";
  }

  private assertWorkDeliveryConfirmed(
    workId: string,
    attemptId: string,
    phase: "result" | "question",
    record: { imStatus?: string | null; imError?: string | null } | null | undefined,
  ): void {
    const outcome = this.workDeliveryOutcome(record);
    if (outcome === "sent") return;
    if (outcome === "failed") {
      throw new Error(
        `Work ${phase} delivery failed for ${workId} attempt ${attemptId}: ${record?.imError ?? "unknown error"}`,
      );
    }
    throw new Error(
      `Work ${phase} delivery unconfirmed for ${workId} attempt ${attemptId}: imStatus=${String(record?.imStatus)}; keep pending verification without blind retry.`,
    );
  }

  private async publishWorkReportToOrigin(
    work: DelegatedWorkRecord,
    attemptId: string,
    text: string,
  ): Promise<boolean> {
    const clean = text.trim();
    const federatedRoom = this.isFederatedRoomWork(work);
    if (!clean || clean.includes("[PASS]")) {
      if (federatedRoom) {
        throw new Error(
          `Federated room work ${work.id} report is empty or [PASS]; refusing to publish.`,
        );
      }
      return false;
    }
    const boundAttemptId = attemptId.trim();
    if (!boundAttemptId) {
      throw new Error(`Work ${work.id} report delivery requires an attempt id.`);
    }
    const { caller } = this.resolveLocalCallerAndPeer(work);
    if (federatedRoom) {
      await this.publishFederatedWorkReply(
        work,
        caller,
        "result",
        boundAttemptId,
        clean,
      );
      return true;
    }
    const target = this.resolveReplyTarget(work);
    if (!target) return false;
    const outbox = this.ctx.outbox;
    if (!outbox) {
      throw new Error("Outbox service unavailable for work report delivery");
    }
    const record = await outbox.publishWorkReport({
      workId: work.id,
      attemptId: boundAttemptId,
      botId: caller.id,
      platform: target.platform,
      accountId: target.accountId,
      channelId: target.channelId,
      body: clean,
    });
    this.assertWorkDeliveryConfirmed(work.id, boundAttemptId, "result", record);
    return true;
  }

  private async publishWorkQuestionToOrigin(
    work: DelegatedWorkRecord,
    text: string,
  ): Promise<"sent" | "skipped" | "unconfirmed"> {
    const clean = text.trim();
    const federatedRoom = this.isFederatedRoomWork(work);
    if (!clean || clean.includes("[PASS]")) {
      if (federatedRoom) {
        throw new Error(
          `Federated room work ${work.id} question is empty or [PASS]; refusing to publish.`,
        );
      }
      return "sent";
    }
    const attemptId = work.attemptId?.trim() ?? "";
    if (!attemptId) {
      throw new Error(`Work ${work.id} question delivery requires an attempt id.`);
    }
    const { caller } = this.resolveLocalCallerAndPeer(work);
    if (federatedRoom) {
      await this.publishFederatedWorkReply(
        work,
        caller,
        "question",
        attemptId,
        clean,
      );
      return "sent";
    }
    const target = this.resolveReplyTarget(work);
    if (!target) return "sent";
    const outbox = this.ctx.outbox;
    if (!outbox) {
      throw new Error("Outbox service unavailable for work question delivery");
    }
    const record = await outbox.publishWorkReport({
      workId: work.id,
      attemptId,
      botId: caller.id,
      platform: target.platform,
      accountId: target.accountId,
      channelId: target.channelId,
      body: clean,
      phase: "question",
    });
    const outcome = this.workDeliveryOutcome(record);
    if (outcome === "sent") return "sent";
    if (outcome === "failed") return "skipped";
    return "unconfirmed";
  }

  // ── Delegation Execution ──

  private dispatchDelegatedWork(work: DelegatedWorkRecord, promptText: string): void {
    const attemptId = work.attemptId;
    if (!attemptId) {
      logger.warn(`Refusing to dispatch work ${work.id} without an attempt binding.`);
      return;
    }
    if (this.isRemoteOrigin(work)) {
      this.scheduleWorkSync();
      return;
    }
    const remoteExecutor = this.isRemoteExecutor(work);
    let caller: MegrezBotConfig | undefined;
    let callee: MegrezBotConfig;
    try {
      if (remoteExecutor) {
        const callerUuid = typeof work.callerUuid === "string" ? work.callerUuid.trim() : "";
        if (!callerUuid) {
          throw new Error(`Work ${work.id} remote caller UUID binding is missing.`);
        }
        callee = this.resolveWorkBot(work, "callee");
        if (callee.private) {
          throw new Error(
            `Work ${work.id} callee Bot "${callee.id}" is private and cannot execute remote work.`,
          );
        }
      } else {
        const parties = this.resolveWorkParties(work);
        caller = parties.caller;
        callee = parties.callee;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        `Refusing to dispatch work ${work.id} attempt ${attemptId}: ${message}`,
      );
      try {
        this.coordination.settleWork(work.id, "failed", message, attemptId);
      } catch (settleErr) {
        logger.warn(
          `Failed to settle mismatched work ${work.id} attempt ${attemptId}: ${settleErr instanceof Error ? settleErr.message : String(settleErr)}`,
        );
      }
      if (remoteExecutor) this.scheduleWorkSync();
      return;
    }
    const workKey = `work:${work.id}`;
    const callerName = remoteExecutor
      ? work.callerBotId
      : caller?.name || caller?.id || work.callerBotId;

    void (async () => {
      let executionError: string | undefined;
      let resultText = "(completed)";
      try {
        const res = await this.ctx.lifeline.sendTurn({
          lifelineKey: workKey,
          bot: callee,
          isMainBot: false,
          isGroup: false,
          platform: "team",
          channelId: workKey,
          userId: work.callerBotId,
          userName: callerName,
          isOwner: false,
          triggerSource: "peer",
          injectAsSystemReminder: true,
          systemReminderSource: "delegation",
          delegationDepth: 1,
          input: promptText,
          disabledTools: [...TEAM_ADMIN_TOOLS],
          delegatedWorkId: work.id,
          delegatedAttemptId: attemptId,
        });
        if (res.error) executionError = res.error;
        else if (res.text) resultText = res.text;
      } catch (err) {
        executionError = err instanceof Error ? err.message : String(err);
      }

      let settled: ReturnType<CoordinationStore["settleWork"]>;
      try {
        settled =
          executionError !== undefined
            ? this.coordination.settleWork(work.id, "failed", executionError, attemptId)
            : this.coordination.settleWork(work.id, "completed", resultText, attemptId);
      } catch (err) {
        logger.warn(
          `Failed to settle work ${work.id} attempt ${attemptId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (remoteExecutor) this.scheduleWorkSync();
        return;
      }
      if (!settled.settled || !settled.work) {
        if (remoteExecutor) this.scheduleWorkSync();
        return;
      }
      this.pendingInboxByWork.delete(settled.work.id);
      if (remoteExecutor) {
        this.scheduleWorkSync();
        return;
      }
      try {
        await this.deliverSettledWork(settled.work, settled.batchWorks, attemptId);
      } catch (err) {
        logger.warn(
          `Failed to deliver settled work ${settled.work.id} attempt ${attemptId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
  }

  private async deliverSettledWork(
    work: DelegatedWorkRecord,
    batchWorks: DelegatedWorkRecord[],
    attemptId: string,
  ): Promise<void> {
    if (this.isRemoteExecutor(work)) {
      this.scheduleWorkSync();
      return;
    }
    if (work.callerLifelineKey.startsWith("cli-work:")) {
      this.resolveLocalCallerAndPeer(work);
      return;
    }
    if (work.deliverTo === "user") {
      const published = await this.publishWorkReportToOrigin(
        work,
        attemptId,
        work.resultText ?? "",
      );
      if (published) return;
    }
    await this.reportBackToCaller(work, batchWorks, attemptId);
  }

  private async reportBackToCaller(
    work: DelegatedWorkRecord,
    batchWorks: DelegatedWorkRecord[],
    attemptId: string,
  ): Promise<void> {
    const { calleeId, calleeName } = this.resolveLocalCallerAndPeer(work);
    const summaryLines = batchWorks.map((w) => {
      const name = this.isRemoteOrigin(w)
        ? w.calleeBotId
        : this.bots.get(w.calleeBotId)?.name ?? w.calleeBotId;
      return `[${w.id}] ${name} (${w.status}):\n${w.resultText ?? "(no output)"}`;
    });

    const delivery = await this.deliverToCaller({
      work,
      fromBotId: calleeId,
      fromBotName: calleeName,
      input: `[Delegated work completed]\n\n${summaryLines.join("\n\n---\n\n")}`,
      steerIfBusy: true,
      resultAttemptId: attemptId,
    });
    if (
      this.isRemoteOrigin(work) &&
      (delivery === "skipped" || delivery === "unconfirmed")
    ) {
      throw new Error(
        `Work ${work.id} result notification delivery is ${delivery}; remote origin delivery is unconfirmed.`,
      );
    }
  }

  // ── Mizar Team Tools Registration ──

  async receiveWorkEvent(e: WorkEvent): Promise<void> {
    if (this.stopped) {
      throw new Error("Team service is stopped; refusing work event.");
    }
    const readyCtx = this.workRuntimeCtx;
    if (!readyCtx) {
      throw new Error("Work receive context is not ready; refusing work event.");
    }
    if (this.workRecoveryPromise) {
      await this.workRecoveryPromise;
    } else {
      await this.startWorkRecovery(readyCtx);
    }
    if (this.stopped) {
      throw new Error("Team service is stopped; refusing work event.");
    }
    if (this.workRuntimeCtx !== readyCtx) {
      throw new Error("Work receive context changed or was disposed; refusing work event.");
    }
    await receiveWork(this.buildWorkReceiver(readyCtx), e);
  }

  async runWorkCommand(
    callerBotId: string,
    input: WorkCommand,
  ): Promise<DelegatedWorkRecord> {
    const id = typeof callerBotId === "string" ? callerBotId.trim() : "";
    if (!id) throw new Error("Caller bot id is required.");
    const bot = this.bots.get(id);
    if (!bot) throw new Error(`Bot "${id}" is not registered on this host.`);
    if (bot.private) {
      throw new Error(`Bot "${id}" is private and cannot run work commands.`);
    }
    const work = await runWorkCommand(
      this.buildTeamToolsHost(),
      {
        botId: bot.id,
        lifelineKey: `cli-work:${bot.id}`,
        isGroup: false,
        platform: "cli",
      },
      input,
    );
    if (this.isRemoteOrigin(work) || this.isRemoteExecutor(work)) {
      this.scheduleWorkSync();
    }
    return work;
  }

  private startWorkRecovery(readyCtx: Context): Promise<void> {
    if (this.workRecoveryPromise) return this.workRecoveryPromise;
    if (this.stopped) return Promise.resolve();
    this.workRecoveryPromise = recoverWork(this.buildWorkReceiver(readyCtx))
      .catch((err) => {
        logger.warn(
          `Failed to recover work state: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        if (!this.stopped) this.scheduleWorkSync();
      });
    return this.workRecoveryPromise;
  }

  private buildWorkReceiver(receiverCtx: Context) {
    return {
      ctx: receiverCtx,
      coordination: this.coordination,
      execute: (work: DelegatedWorkRecord, prompt: string): void => {
        this.dispatchDelegatedWork(work, prompt);
      },
      notify: (work: DelegatedWorkRecord, phase: "question" | "result"): Promise<void> =>
        this.notifyWork(work, phase),
    };
  }

  private async notifyWork(
    work: DelegatedWorkRecord,
    phase: "question" | "result",
  ): Promise<void> {
    if (this.isRemoteExecutor(work)) {
      this.scheduleWorkSync();
      return;
    }
    const peer = this.resolveLocalCallerAndPeer(work);
    if (work.callerLifelineKey.startsWith("cli-work:")) return;
    if (phase === "question") {
      const attemptId = work.attemptId?.trim() ?? "";
      if (!attemptId) {
        throw new Error(`Work ${work.id} question notification requires an attempt id.`);
      }
      const delivery = await this.deliverToCaller({
        work,
        fromBotId: peer.calleeId,
        fromBotName: peer.calleeName,
        input: `[Ask-Back on Work ${work.id} from ${peer.calleeName}]: ${work.question ?? ""}
Attempt ${attemptId}.
Reply via answer_work(work_id="${work.id}", attempt_id="${attemptId}", answer="...") to resume.`,
        steerIfBusy: true,
      });
      if (
        this.isRemoteOrigin(work) &&
        (delivery === "skipped" || delivery === "unconfirmed")
      ) {
        throw new Error(
          `Work ${work.id} question notification delivery is ${delivery}; remote origin delivery is unconfirmed.`,
        );
      }
      return;
    }
    const attemptId = work.attemptId?.trim() ?? "";
    if (!attemptId) {
      throw new Error(`Work ${work.id} result notification requires an attempt id.`);
    }
    await this.deliverSettledWork(work, [work], attemptId);
  }

  private scheduleWorkSync(): void {
    this.ctx.federation?.scheduleControlPlaneSync?.();
  }

  private buildTeamToolsHost(): TeamToolsHost {
    return {
      ctx: this.ctx,
      bots: this.bots,
      coordination: this.coordination,
      defaultBotId: this.defaultBotId,
      isMainBot: (id) => this.isMainBot(id),
      getPrimaryMainBotId: () => this.getPrimaryMainBotId(),
      findBotByRef: (ref) => this.findBotByRef(ref),
      createBotDirect: (bot, soul) => this.createBotDirect(bot, soul),
      upsertBotDirect: (bot, soul) => this.upsertBotDirect(bot, soul),
      getBotLiveStatus: (id) => this.getBotLiveStatus(id),
      getExtraPromptForBot: (id) => this.getExtraPromptForBot(id),
      getDisabledToolsForBot: (id) => this.getDisabledToolsForBot(id),
      consumePendingNotesForBot: (id) => this.consumePendingNotesForBot(id),
      validateWorkspaceCwd: (cwd) => this.validateWorkspaceCwd(cwd),
      slugifyBotId: (name) => this.slugifyBotId(name),
      dispatchDelegatedWork: (w, p) => this.dispatchDelegatedWork(w, p),
      deliverToCaller: (opts) => this.deliverToCaller(opts),
      retractWorkInboxMessages: (workId) => this.retractWorkInboxMessages(workId),
    };
  }

  private async registerTeamTools(): Promise<void> {
    await registerTeamTools(this.buildTeamToolsHost());
  }
}
