import type { Context } from "cordis";

import type { BotDetailedStatus } from "./bot-status.js";
import type { BotCapabilityProfile, MegrezBotConfig } from "./config.js";
import type { CoordinationStore, DelegatedWorkRecord, WorkReplyTarget } from "./coordination.js";
import { wrapSystemReminder } from "./delegation.js";
import { formatProviderModel, normalizeProviderModel } from "./team.js";

const VALID_BOT_PROFILES = new Set<BotCapabilityProfile>([
  "main",
  "channel-assistant",
  "qq-assistant",
  "developer",
  "custom",
]);

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return undefined;
  return trimmed;
}

function parseBotProfile(raw: unknown): BotCapabilityProfile | undefined {
  const s = optionalTrimmed(raw)?.toLowerCase();
  if (!s) return undefined;
  return VALID_BOT_PROFILES.has(s as BotCapabilityProfile)
    ? (s as BotCapabilityProfile)
    : undefined;
}

export interface TeamToolsHost {
  readonly ctx: Context;
  readonly bots: Map<string, MegrezBotConfig>;
  readonly coordination: CoordinationStore;
  readonly defaultBotId: string;
  isMainBot(botId?: string): boolean;
  getPrimaryMainBotId(): string;
  findBotByRef(ref: string): MegrezBotConfig | undefined;
  createBotDirect(bot: MegrezBotConfig, soul?: string): MegrezBotConfig;
  upsertBotDirect(bot: MegrezBotConfig, soul?: string): MegrezBotConfig;
  getBotLiveStatus(botId: string): BotDetailedStatus;
  getExtraPromptForBot(botId: string): string | undefined;
  getDisabledToolsForBot(botId: string): string[];
  consumePendingNotesForBot(botId: string): Array<{ source: string; text: string }>;
  validateWorkspaceCwd(rawCwd?: unknown): string | undefined;
  slugifyBotId(name: string): string;
  dispatchDelegatedWork(work: DelegatedWorkRecord, promptText: string): void;
  deliverToCaller(opts: {
    work: DelegatedWorkRecord;
    fromBotId: string;
    fromBotName: string;
    input: string;
    steerIfBusy?: boolean;
  }): Promise<"steered" | "turn" | "skipped" | "unconfirmed">;
  retractWorkInboxMessages(workId: string): Promise<number>;
}


export interface WorkCommand {
  action: "delegate" | "answer" | "cancel";
  to?: string;
  goal?: string;
  workId?: string;
  attemptId?: string;
  answer?: string;
  reason?: string;
  deliverTo?: "me" | "user";
  roomId?: string;
}

export interface WorkActor {
  botId: string;
  lifelineKey: string;
  isGroup?: boolean;
  platform?: string;
  accountId?: string;
  channelId?: string;
}

interface WorkCommandResult {
  work: DelegatedWorkRecord;
  remote: boolean;
  retracted: number;
  outcome?: "cancelled" | "already_cancelled" | "unconfirmed" | "not_cancellable";
  text?: string;
  targetName?: string;
  targetAddress?: string;
}

function scheduleWorkSync(host: TeamToolsHost): void {
  host.ctx.federation?.scheduleControlPlaneSync?.();
}

function localHostId(host: TeamToolsHost): string {
  return host.ctx.federation?.hostId?.trim() || "local";
}

function sameHostId(left?: string, right?: string): boolean {
  const l = typeof left === "string" ? left.trim().toLowerCase() : "";
  const r = typeof right === "string" ? right.trim().toLowerCase() : "";
  return Boolean(l && r && l === r);
}

function botUuid(host: TeamToolsHost, botId: string): string | undefined {
  const bot = host.bots.get(botId) ?? host.findBotByRef(botId);
  const uuid = typeof bot?.uuid === "string" ? bot.uuid.trim() : "";
  return uuid || undefined;
}

function sameUuid(left?: string, right?: string): boolean {
  const l = typeof left === "string" ? left.trim().toLowerCase() : "";
  const r = typeof right === "string" ? right.trim().toLowerCase() : "";
  return Boolean(l && r && l === r);
}

function isHcWork(work: DelegatedWorkRecord): boolean {
  return work.calleeBotId.startsWith("hc:");
}

async function bindFederatedRoom(
  host: TeamToolsHost,
  actorId: string,
  roomId: string,
  callerUuidBefore: string,
  localHostBefore: string,
): Promise<{ callerLifelineKey: string; replyTarget: WorkReplyTarget; roomId: string }> {
  const federation = host.ctx.federation;
  if (!federation?.getRoom) {
    throw new Error("Federation is unavailable; cannot bind a federated room.");
  }
  const id = roomId.trim();
  if (!id) throw new Error("Federated roomId is required.");
  const room = await federation.getRoom(id);
  if (!room) throw new Error(`Federated room "${id}" not found.`);
  const hostId = federation.hostId?.trim();
  if (!hostId) throw new Error("Local host identity is unavailable for federated room work.");
  if (!sameHostId(localHostBefore, hostId)) {
    throw new Error(`Local host identity changed while resolving federated room "${room.id}".`);
  }
  const member = `${actorId}@${hostId}`.toLowerCase();
  if (!Array.isArray(room.members) || !room.members.some((m) => typeof m === "string" && m.toLowerCase() === member)) {
    throw new Error(`Bot "${actorId}@${hostId}" is not a member of federated room "${room.id}".`);
  }
  const callerUuidAfter = botUuid(host, actorId);
  if (!sameUuid(callerUuidBefore, callerUuidAfter)) {
    throw new Error(`Caller Bot "${actorId}" UUID changed while resolving federated room "${room.id}".`);
  }
  return {
    callerLifelineKey: `room:fed:${room.id}:${actorId}`,
    replyTarget: {
      platform: "federation",
      accountId: hostId,
      channelId: room.id,
    },
    roomId: room.id,
  };
}

type ResolvedWorkTarget = {
  hostId: string;
  id: string;
  uuid: string;
  name: string;
  private: boolean;
  local: boolean;
};

async function resolveDelegateTarget(host: TeamToolsHost, rawTo: string): Promise<ResolvedWorkTarget> {
  const ref = rawTo.trim();
  if (!ref) throw new Error(`Bot "${rawTo}" not found.`);
  const atCount = (ref.match(/@/g) ?? []).length;
  let botRef = ref;
  let hostRef = "";
  if (atCount > 0) {
    if (atCount !== 1) {
      throw new Error(`Invalid Bot reference "${rawTo}": expected bot@host.`);
    }
    const at = ref.indexOf("@");
    botRef = ref.slice(0, at).trim();
    hostRef = ref.slice(at + 1).trim();
    if (!botRef || !hostRef) {
      throw new Error(`Invalid Bot reference "${rawTo}": expected bot@host.`);
    }
  }
  const localHost = localHostId(host);
  if (!hostRef || sameHostId(hostRef, localHost)) {
    const bot = hostRef ? host.bots.get(botRef) : host.findBotByRef(botRef);
    if (!bot) throw new Error(`Bot "${rawTo}" not found.`);
    const uuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!uuid) {
      throw new Error(`Bot "${bot.name}" has no registered UUID and cannot receive delegated work.`);
    }
    return {
      hostId: localHost,
      id: bot.id,
      uuid,
      name: bot.name,
      private: Boolean(bot.private),
      local: true,
    };
  }
  const federation = host.ctx.federation;
  if (!federation?.resolveWorkTarget) {
    throw new Error("Federation is unavailable; cannot resolve remote Bot target.");
  }
  const resolved = await federation.resolveWorkTarget(ref);
  if (!resolved) throw new Error(`Remote Bot "${rawTo}" was not found.`);
  const remoteHost = typeof resolved.hostId === "string" ? resolved.hostId.trim() : "";
  const remoteId = typeof resolved.id === "string" ? resolved.id.trim() : "";
  const remoteUuid = typeof resolved.uuid === "string" ? resolved.uuid.trim() : "";
  if (!remoteHost || !remoteId || !remoteUuid) {
    throw new Error(`Remote Bot "${rawTo}" resolved without complete identity.`);
  }
  if (!sameHostId(remoteHost, hostRef)) {
    throw new Error(`Remote Bot "${rawTo}" resolved to unexpected host "${remoteHost}".`);
  }
  const localHostAfter = localHostId(host);
  if (sameHostId(remoteHost, localHostAfter)) {
    throw new Error(`Remote Bot "${rawTo}" resolved to local host "${remoteHost}"; explicit foreign host cannot fall back locally.`);
  }
  return {
    hostId: remoteHost,
    id: remoteId,
    uuid: remoteUuid,
    name: typeof resolved.name === "string" && resolved.name.trim() ? resolved.name.trim() : remoteId,
    private: Boolean(resolved.private),
    local: false,
  };
}

async function cancelLocalWorkAttempt(
  host: TeamToolsHost,
  workId: string,
  attemptId: string,
  reason?: string,
): Promise<{
  outcome: "cancelled" | "already_cancelled" | "unconfirmed" | "not_cancellable";
  text: string;
  retracted: number;
}> {
  const id = workId.trim();
  const attemptKey = attemptId.trim();
  if (!id || !attemptKey) {
    return {
      outcome: "not_cancellable",
      text: `Work ${id || workId} has no exact attempt binding.`,
      retracted: 0,
    };
  }
  const lock = host.coordination.beginWorkCancellation(id, attemptKey, reason);
  if (!lock.locked) {
    if (lock.cancelled) {
      return {
        outcome: "already_cancelled",
        text: `Work ${id} attempt ${attemptKey} is already cancelled.`,
        retracted: 0,
      };
    }
    return {
      outcome: "not_cancellable",
      text: lock.error ?? `Work ${id} attempt ${attemptKey} cannot be cancelled.`,
      retracted: 0,
    };
  }
  let confirmed = false;
  let cancelError = "";
  try {
    confirmed = await host.ctx.lifeline.cancelDelegatedAttempt(id, attemptKey);
  } catch (err) {
    cancelError = err instanceof Error ? err.message : String(err);
  }
  if (!confirmed) {
    const detail = cancelError ? `: ${cancelError}` : "";
    return {
      outcome: "unconfirmed",
      text: `Cancellation of work ${id} attempt ${attemptKey} is unconfirmed${detail}; it remains cancelling and can be retried.`,
      retracted: 0,
    };
  }
  const finalized = host.coordination.finalizeWorkCancelled(id, attemptKey);
  if (!finalized.ok) {
    return {
      outcome: "unconfirmed",
      text: `Cancellation of work ${id} attempt ${attemptKey} could not be finalized: ${finalized.error ?? "unknown state"}`,
      retracted: 0,
    };
  }
  const retracted = await host.retractWorkInboxMessages(id);
  return {
    outcome: "cancelled",
    text: `Cancelled work ${id} attempt ${attemptKey}${retracted > 0 ? ` (retracted ${retracted} inbox message(s))` : ""}.`,
    retracted,
  };
}

async function executeWorkCommand(
  host: TeamToolsHost,
  actor: WorkActor,
  input: WorkCommand,
): Promise<WorkCommandResult> {
  const actorId = String(actor.botId ?? "").trim();
  if (!actorId) throw new Error("Trusted caller identity unavailable.");
  if (input.roomId !== undefined && input.action !== "delegate") {
    throw new Error("roomId is only supported for delegate commands.");
  }
  if (input.roomId !== undefined && actor.platform !== "cli") {
    throw new Error("Delegation roomId is only accepted from the trusted local CLI.");
  }

  if (input.action === "delegate") {
    const rawLifelineKey = String(actor.lifelineKey ?? "").trim();
    const isFederatedRoomSource = actor.platform === "federation" && actor.isGroup === true;
    let roomId: string | undefined;
    if (input.roomId !== undefined) {
      roomId = String(input.roomId).trim();
      if (!roomId) throw new Error("Federated roomId cannot be empty.");
    }
    if (isFederatedRoomSource) {
      const roomChannelId = String(actor.channelId ?? "").trim();
      if (!roomChannelId) throw new Error("Federated room source lacks a trusted channelId.");
      const expectedLifelineKey = `room:fed:${roomChannelId}:${actorId}`;
      if (String(actor.lifelineKey ?? "") !== expectedLifelineKey) {
        throw new Error("Federated room source lifelineKey does not match its trusted channelId.");
      }
      if (roomId !== undefined) throw new Error("Federated room source cannot override its roomId.");
      roomId = roomChannelId;
    }
    if (!rawLifelineKey && roomId === undefined) {
      throw new Error("Trusted caller lifelineKey unavailable.");
    }
    const callerBefore = host.bots.get(actorId);
    const callerUuid = botUuid(host, actorId);
    if (!callerUuid) throw new Error(`Caller Bot "${actorId}" has no registered UUID.`);
    const localHostBefore = localHostId(host);
    const goal = String(input.goal ?? "").trim();
    if (!goal) throw new Error("Delegation goal cannot be empty.");
    const target = await resolveDelegateTarget(host, String(input.to ?? ""));
    if (!target.local) {
      const callerAfter = host.bots.get(actorId);
      if (!callerAfter) throw new Error(`Caller Bot "${actorId}" no longer exists.`);
      if (callerAfter.private) {
        throw new Error(`Private Bot "${callerAfter.name}" cannot create remote delegated work.`);
      }
      const callerUuidAfter = botUuid(host, actorId);
      if (!sameUuid(callerUuid, callerUuidAfter)) {
        throw new Error(`Caller Bot "${actorId}" UUID changed while resolving remote target.`);
      }
      if (!callerBefore || !sameUuid(callerBefore.uuid, callerUuid)) {
        throw new Error(`Caller Bot "${actorId}" no longer matches the resolved UUID.`);
      }
      const localHostAfter = localHostId(host);
      if (!sameHostId(localHostBefore, localHostAfter)) {
        throw new Error(`Local host identity changed while resolving "${String(input.to ?? "")}".`);
      }
      if (sameHostId(target.hostId, localHostAfter)) {
        throw new Error(`Remote Bot "${String(input.to ?? "")}" resolved to local host "${localHostAfter}".`);
      }
    }
    const deliverTo = input.deliverTo === "user" ? "user" : "me";
    let callerLifelineKey = rawLifelineKey;
    let replyTarget: WorkReplyTarget | undefined;
    if (roomId !== undefined) {
      const room = await bindFederatedRoom(host, actorId, roomId, callerUuid, localHostBefore);
      if (!target.local) {
        const callerFinal = host.bots.get(actorId);
        if (!callerFinal || callerFinal.private) {
          throw new Error(`Private Bot "${callerFinal?.name ?? actorId}" cannot create remote delegated work.`);
        }
        if (!sameUuid(callerUuid, botUuid(host, actorId))) {
          throw new Error(`Caller Bot "${actorId}" UUID changed while resolving federated room "${room.roomId}".`);
        }
        if (!sameHostId(localHostBefore, localHostId(host))) {
          throw new Error(`Local host identity changed while resolving federated room "${room.roomId}".`);
        }
      }
      callerLifelineKey = room.callerLifelineKey;
      replyTarget = room.replyTarget;
    } else {
      const platform = String(actor.platform ?? "").trim();
      const accountId = String(actor.accountId ?? "").trim();
      const channelId = String(actor.channelId ?? "");
      const isExternalGroup =
        (actor.isGroup === true || callerLifelineKey.startsWith("group:")) &&
        !["team", "federation", "hc"].includes(platform);
      if (isExternalGroup) {
        if (!platform || !accountId || !channelId.trim()) {
          throw new Error("External group caller lacks trusted platform, accountId, or channelId for reply routing.");
        }
        replyTarget = { platform, accountId, channelId };
      }
    }
    if (deliverTo === "user" && !replyTarget && actor.platform !== "cli") {
      throw new Error("deliver_to=user requires a trusted federated room or group source.");
    }
    if (target.local && target.id === actorId) throw new Error("Cannot delegate work to yourself.");
    if (target.private) {
      throw new Error(`"${target.name}" is a Private Bot and cannot receive delegated work.`);
    }
    if (deliverTo === "me" && target.local && host.coordination.wouldCreateCycle(actorId, target.id)) {
      throw new Error(`Cannot delegate work from "${actorId}" to "${target.id}": would create a delegation cycle.`);
    }
    let callerHost: string | undefined;
    if (!target.local) {
      const federationHost = host.ctx.federation?.hostId?.trim();
      if (!federationHost) throw new Error("Local host identity is unavailable for remote delegation.");
      if (sameHostId(federationHost, target.hostId)) {
        throw new Error(`Remote Bot "${String(input.to ?? "")}" resolved to local host.`);
      }
      callerHost = federationHost;
    }
    const work = host.coordination.createWork({
      callerBotId: actorId,
      calleeBotId: target.id,
      callerLifelineKey,
      goal,
      deliverTo,
      callerUuid,
      calleeUuid: target.uuid,
      ...(replyTarget ? { replyTarget } : {}),
      ...(!target.local && callerHost ? { callerHost, calleeHost: target.hostId } : {}),
    });
    if (!target.local) {
      scheduleWorkSync(host);
      return {
        work,
        remote: true,
        retracted: 0,
        targetName: target.name,
        targetAddress: `${target.id}@${target.hostId}`,
      };
    }
    const callerName = host.bots.get(actorId)?.name ?? actorId;
    host.dispatchDelegatedWork(work, `[Delegated Work ${work.id} from ${callerName}]\n\n${goal}`);
    return { work, remote: false, retracted: 0, targetName: target.name };
  }

  if (input.action === "answer") {
    const workId = String(input.workId ?? "").trim();
    const attemptId = String(input.attemptId ?? "").trim();
    const answer = String(input.answer ?? "").trim();
    if (!workId) throw new Error("work_id is required.");
    if (!attemptId) throw new Error("Exact attempt_id is required.");
    if (!answer) throw new Error("Answer cannot be empty.");
    const work = host.coordination.getWork(workId);
    if (!work) throw new Error(`Work ${workId} not found.`);
    if (work.remoteRole === "executor") {
      throw new Error(`Work ${workId} is a remote executor projection and cannot be answered from this host.`);
    }
    if (work.callerBotId !== actorId) throw new Error("Only the work caller may answer this work.");
    if (isHcWork(work) || !work.callerUuid || !work.calleeUuid) {
      throw new Error(`Work ${workId} lacks persisted Bot identities and cannot resume.`);
    }
    if (!sameUuid(work.callerUuid, botUuid(host, actorId))) {
      throw new Error(`Work ${workId} caller Bot UUID does not match this caller.`);
    }
    const remoteOrigin = work.remoteRole === "origin";
    if (!remoteOrigin && !sameUuid(work.calleeUuid, botUuid(host, work.calleeBotId))) {
      throw new Error(`Work ${workId} callee Bot UUID does not match the bound callee.`);
    }
    const res = host.coordination.answerAsk(workId, answer, attemptId);
    if (!res.ok) throw new Error(res.error);
    if (remoteOrigin) {
      scheduleWorkSync(host);
      return { work: res.work, remote: true, retracted: 0 };
    }
    const callerName = host.bots.get(actorId)?.name ?? actorId;
    host.dispatchDelegatedWork(
      res.work,
      `[Answer from ${callerName} for Work ${res.work.id}]: ${answer}\n\nContinue and complete Work ${res.work.id}.`,
    );
    return { work: res.work, remote: false, retracted: 0 };
  }

  const workId = String(input.workId ?? "").trim();
  const attemptId = String(input.attemptId ?? "").trim();
  if (!workId) throw new Error("work_id is required.");
  if (!attemptId) throw new Error("attempt_id is required to cancel an exact work attempt.");
  const work = host.coordination.getWork(workId);
  if (!work) throw new Error(`Work ${workId} not found.`);
  if (work.remoteRole === "executor") {
    throw new Error(`Work ${workId} is a remote executor projection and cannot be cancelled from this host.`);
  }
  const actorUuid = botUuid(host, actorId);
  if (!actorUuid) throw new Error(`Caller Bot "${actorId}" has no registered UUID.`);
  const callerActor = work.callerBotId === actorId;
  if (!callerActor && !host.isMainBot(actorId)) throw new Error("Not authorized to cancel this work.");
  if (!isHcWork(work) && (!work.callerUuid || !work.calleeUuid)) {
    throw new Error(`Work ${workId} lacks persisted Bot identities and cannot be cancelled.`);
  }
  if (callerActor && (!work.callerUuid || !sameUuid(work.callerUuid, actorUuid))) {
    throw new Error(`Work ${workId} caller Bot UUID does not match this caller.`);
  }
  const remoteOrigin = work.remoteRole === "origin";
  if (remoteOrigin) {
    const lock = host.coordination.beginWorkCancellation(workId, attemptId, input.reason);
    if (!lock.locked && !lock.cancelled) {
      throw new Error(lock.error ?? `Work ${workId} attempt ${attemptId} cannot be cancelled.`);
    }
    if (lock.cancelled) {
      return {
        work: lock.work ?? work,
        remote: true,
        retracted: 0,
        outcome: "already_cancelled",
        text: `Work ${workId} attempt ${attemptId} is already cancelled.`,
      };
    }
    scheduleWorkSync(host);
    const updated = lock.work ?? host.coordination.getWork(workId);
    if (!updated) throw new Error(`Work ${workId} not found after cancellation lock.`);
    const targetHost = updated.calleeHost;
    return {
      work: updated,
      remote: true,
      retracted: 0,
      outcome: "unconfirmed",
      text: `Cancellation of work ${workId} attempt ${attemptId} is pending confirmation for ${targetHost ?? "remote host"}; delivery receipt has not been received (status=${updated.status}).`,
    };
  }
  const result = await cancelLocalWorkAttempt(host, workId, attemptId, input.reason);
  if (result.outcome === "cancelled") {
    const reasonTag = input.reason?.trim() ? ` (${input.reason.trim()})` : "";
    host.coordination.addNote(
      work.calleeBotId,
      actorId,
      `Delegated work ${workId} was cancelled${reasonTag}.`,
    );
  }
  return {
    work: host.coordination.getWork(workId) ?? work,
    remote: false,
    retracted: result.retracted,
    outcome: result.outcome,
    text: result.text,
  };
}

export async function runWorkCommand(
  host: TeamToolsHost,
  actor: WorkActor,
  input: WorkCommand,
): Promise<DelegatedWorkRecord> {
  const result = await executeWorkCommand(host, actor, input);
  if (input.action === "cancel" && result.outcome === "not_cancellable") {
    throw new Error(result.text ?? "Work cannot be cancelled.");
  }
  return result.work;
}

export async function registerTeamTools(host: TeamToolsHost): Promise<void> {
    const tools = host.ctx.agentTools;


    await tools.registerTool<Record<string, never>>(
      {
        name: "list_bots",
        capability: "team-collab",
        description:
          "List all Bots on the team (Main Bots, roles, models, live statuses, and open delegated works). Private Bots are redacted.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: true, idempotentHint: true },
        promptSnippet: "List team Bots, live statuses, and open delegated works.",
        parameters: { type: "object", properties: {} },
        execute: async (_args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          const primaryMain = host.getPrimaryMainBotId();
          const lines: string[] = ["## Team Bots"];
          for (const b of host.bots.values()) {
            if (b.private && b.id !== actorId) {
              lines.push(`- ${b.name} (Private Bot — isolated)`);
              continue;
            }
            const tags: string[] = [];
            if (b.id === primaryMain) tags.push("Primary Main Bot");
            else if (host.isMainBot(b.id)) tags.push("Main Bot");
            if (b.id === actorId) tags.push("you");
            if (b.private) tags.push("Private");
            const status = host.getBotLiveStatus(b.id);
            const openCount = host.coordination.listOpenWorksForBot(b.id).length;
            const meta = [
              `id=${b.id}`,
              ...(b.uuid ? [`uuid=${b.uuid}`] : []),
              ...(b.role ? [`role="${b.role}"`] : []),
              ...(b.profile ? [`profile=${b.profile}`] : []),
              `status=${status}`,
              ...(openCount > 0 ? [`openWorks=${openCount}`] : []),
              ...(b.model ? [`model=${formatProviderModel(b.provider, b.model)}`] : []),
              ...(b.cwd ? [`cwd=${b.cwd}`] : []),
            ];
            lines.push(
              `- ${b.name}${tags.length ? ` [${tags.join(", ")}]` : ""} (${meta.join(", ")})`,
            );
          }
          const actorUuid = botUuid(host, actorId);
          const mine = host.coordination
            .listAllOpenWorks()
            .filter(
              (w) =>
                (w.callerBotId === actorId && sameUuid(w.callerUuid, actorUuid)) ||
                (w.calleeBotId === actorId && sameUuid(w.calleeUuid, actorUuid)),
            );
          if (mine.length > 0) {
            lines.push("", "## Open Delegated Works");
            for (const w of mine) {
              const caller = host.bots.get(w.callerBotId)?.name ?? w.callerBotId;
              const callee = host.bots.get(w.calleeBotId)?.name ?? w.calleeBotId;
              const q =
                w.status === "waiting_ask" && w.question
                  ? ` — WAITING FOR ANSWER: "${w.question}"`
                  : "";
              lines.push(
                `- [${w.id}] (work_id=${w.id}, attempt_id=${w.attemptId ?? "missing"}) ${caller} -> ${callee} (${w.status}): ${w.goal.slice(0, 140)}${q}`,
              );
            }
          }
          return { text: lines.join("\n") };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      name: string;
      role: string;
      instructions: string;
      profile?: string;
      model?: string;
      provider?: string;
      cwd?: string;
    }>(
      {
        name: "create_bot",
        capability: "team-admin",
        description:
          "Create a new specialist Bot on the team (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Create a new specialist Bot on the team (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            role: { type: "string" },
            instructions: { type: "string", description: "Complete SOUL.md, including duties, behavior and voice." },
            profile: {
              type: "string",
              enum: ["channel-assistant", "qq-assistant", "developer", "custom"],
              description: "Capability profile (e.g. 'developer', 'channel-assistant', 'custom').",
            },
            model: { type: "string" },
            provider: { type: "string" },
            cwd: { type: "string" },
          },
          required: ["name", "role", "instructions"],
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return {
              text: "Only a Main Bot can create new Bots.",
              isError: true,
            };
          }
          try {
            const name = String(args.name ?? "").trim();
            const role = String(args.role ?? "").trim().slice(0, 24);
            const instructions = String(args.instructions ?? "").trim();
            if (!name || !role || !instructions) {
              return {
                text: "name, role, and instructions are required.",
                isError: true,
              };
            }
            const existing = host.findBotByRef(name);
            if (existing) {
              return {
                text: `Bot "${existing.name}" (id=${existing.id}) already exists.`,
                isError: true,
              };
            }
            const creator = host.bots.get(actorId);
            const id = host.slugifyBotId(name);
            const cwd = host.validateWorkspaceCwd(args.cwd);
            const profile = parseBotProfile(args.profile);
            const { provider, model } = normalizeProviderModel(
              optionalTrimmed(args.provider) ?? creator?.provider,
              optionalTrimmed(args.model) ?? creator?.model,
            );
            const created: MegrezBotConfig = {
              id,
              name,
              role,
              ...(profile ? { profile } : {}),
              provider,
              model,
              ...(cwd ? { cwd } : {}),
              restrictToWorkspace: true,
            };
            const saved = host.createBotDirect(created, instructions);
            host.ctx.lifeline?.syncBotBundle?.(saved);
            host.ctx.federation?.scheduleControlPlaneSync?.();
            return {
              text: `Created Bot "${saved.name}" (id=${saved.id}, uuid=${saved.uuid}, role="${saved.role ?? ""}").`,
            };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      target?: string;
      name?: string;
      role?: string;
      instructions?: string;
      profile?: string;
      model?: string;
      provider?: string;
      cwd?: string;
    }>(
      {
        name: "update_bot",
        capability: "team-admin",
        description:
          "Update a non-private Bot's profile, instructions, capability profile, or model (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, idempotentHint: true },
        promptSnippet: "Update a non-private Bot's profile (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            target: { type: "string" },
            name: { type: "string" },
            role: { type: "string" },
            instructions: { type: "string", description: "Complete SOUL.md, including duties, behavior and voice." },
            profile: {
              type: "string",
              enum: ["main", "channel-assistant", "qq-assistant", "developer", "custom"],
            },
            model: { type: "string" },
            provider: { type: "string" },
            cwd: { type: "string" },
          },
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return {
              text: "Only a Main Bot can update Bot profiles.",
              isError: true,
            };
          }
          const targetRef = optionalTrimmed(args.target);
          const target = targetRef
            ? host.findBotByRef(targetRef)
            : host.bots.get(actorId);
          if (!target) {
            return { text: `Bot "${targetRef ?? actorId}" not found.`, isError: true };
          }
          if (target.id !== actorId) {
            if (!host.isMainBot(actorId)) {
              return {
                text: "Ordinary Bots may only update their own profile.",
                isError: true,
              };
            }
            if (target.private) {
              return {
                text: `"${target.name}" is a Private Bot and cannot be modified by other Bots.`,
                isError: true,
              };
            }
          }
          try {
            const nextCwd =
              args.cwd !== undefined && args.cwd !== null
                ? host.validateWorkspaceCwd(args.cwd)
                : target.cwd;
            const nextName = optionalTrimmed(args.name);
            const nextRole = optionalTrimmed(args.role);
            const nextProfile = parseBotProfile(args.profile);
            const { provider: nextProvider, model: nextModel } =
              normalizeProviderModel(
                optionalTrimmed(args.provider) ?? target.provider,
                optionalTrimmed(args.model) ?? target.model,
              );
            const updated: MegrezBotConfig = {
              ...target,
              ...(nextName ? { name: nextName } : {}),
              ...(nextRole ? { role: nextRole.slice(0, 24) } : {}),
              ...(nextProfile ? { profile: nextProfile } : {}),
              provider: nextProvider,
              model: nextModel,
              ...(nextCwd ? { cwd: nextCwd } : {}),
            };
            const saved = host.upsertBotDirect(updated, args.instructions);
            host.ctx.lifeline?.syncBotBundle?.(saved);
            host.ctx.federation?.scheduleControlPlaneSync?.();
            return { text: `Updated Bot "${saved.name}" (id=${saved.id}).` };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      to: string;
      goal: string;
      deliver_to?: "me" | "user";
    }>(
      {
        name: "delegate_work",
        capability: "team-collab",
        description:
          "Delegate tracked async work to another non-private Bot (local ref, or explicit bot@host for a remote Bot). Goal must be self-contained (objective, paths/context, constraints, expected output). Results arrive automatically.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Delegate tracked async work (self-contained goal) to another Bot.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target Bot name/ID locally, or explicit bot@host for a remote Bot." },
            goal: {
              type: "string",
              description: "Self-contained task goal, relevant context/paths, constraints, and expected output format.",
            },
            deliver_to: {
              type: "string",
              enum: ["me", "user"],
              description: "'me' (default) returns result to you; 'user' sends worker reply straight to the originating group chat.",
            },
          },
          required: ["to", "goal"],
        },
        execute: async (args, tctx) => {
          const callerId = String(tctx.botId ?? "").trim();
          if (!callerId) return { text: "Trusted caller identity unavailable.", isError: true };
          if ((tctx.delegationDepth ?? 0) >= 1) {
            return { text: "Single-hop delegation forbids re-delegating work.", isError: true };
          }
          if (tctx.verifyMode) {
            return { text: "Read-only verifier mode cannot delegate work.", isError: true };
          }
          if ("roomId" in args || "room_id" in args) {
            return { text: "Delegation roomId cannot be supplied by model arguments.", isError: true };
          }
          try {
            const result = await executeWorkCommand(
              host,
              {
                botId: callerId,
                lifelineKey: String(tctx.lifelineKey ?? "").trim(),
                isGroup: tctx.isGroup,
                platform: tctx.platform,
                accountId: tctx.accountId,
                channelId: tctx.channelId,
              },
              {
                action: "delegate",
                to: String(args.to ?? ""),
                goal: String(args.goal ?? ""),
                deliverTo: args.deliver_to,
              },
            );
            const targetLabel = result.targetAddress ?? result.targetName ?? result.work.calleeBotId;
            const attemptId = result.work.attemptId ?? "";
            return {
              text: `Delegated work ${result.work.id} attempt ${attemptId} to ${targetLabel} (deliver_to=${result.work.deliverTo}). Results will arrive automatically.`,
            };
          } catch (err) {
            return { text: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ question: string; work_id?: string }>(
      {
        name: "ask_back",
        capability: "team-collab",
        description:
          "Pause the bound delegated work attempt and ask the caller Bot a blocking clarifying question (yields turn until answered).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Ask the delegating Bot a blocking question for the bound work attempt and yield turn.",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string" },
            work_id: { type: "string" },
          },
          required: ["question"],
        },
        execute: async (args, tctx) => {
          const workerId = String(tctx.botId ?? "").trim();
          if (!workerId) return { text: "Trusted caller identity unavailable.", isError: true };
          const workId = String(tctx.delegatedWorkId ?? "").trim();
          const attemptId = String(tctx.delegatedAttemptId ?? "").trim();
          if (!workId || !attemptId) {
            return {
              text: "ask_back requires a bound delegated work attempt.",
              isError: true,
            };
          }
          const explicitId = String(args.work_id ?? "").trim();
          if (explicitId && explicitId !== workId) {
            return {
              text: `Work ${explicitId} does not match bound delegated work ${workId}.`,
              isError: true,
            };
          }
          const work = host.coordination.getWork(workId);
          if (!work) return { text: `Work ${workId} not found.`, isError: true };
          if (work.remoteRole === "origin") {
            return {
              text: `Work ${workId} is a remote origin work and cannot ask_back on this host.`,
              isError: true,
            };
          }
          const isExecutorProjection = work.remoteRole === "executor";
          if (work.calleeBotId !== workerId) {
            return { text: `Work ${workId} is not assigned to this Bot.`, isError: true };
          }
          const workerUuid = botUuid(host, workerId);
          if (!work.calleeUuid || !sameUuid(work.calleeUuid, workerUuid)) {
            return { text: `Work ${workId} is not bound to this Bot UUID.`, isError: true };
          }
          if (!isExecutorProjection && (!work.callerUuid || !sameUuid(work.callerUuid, botUuid(host, work.callerBotId)))) {
            return {
              text: `Work ${workId} caller Bot UUID does not match the bound caller.`,
              isError: true,
            };
          }
          if (work.attemptId !== attemptId) {
            return {
              text: `Work ${workId} attempt ${attemptId} is not current.`,
              isError: true,
            };
          }
          const question = String(args.question ?? "").trim();
          if (!question) return { text: "Ask-back question cannot be empty.", isError: true };
          const res = host.coordination.markWaitingAsk(workId, question, attemptId);
          if (!res.ok) return { text: res.error, isError: true };

          const workerName = host.bots.get(workerId)?.name ?? workerId;
          const waitingAttempt = res.work.attemptId;
          if (!waitingAttempt) {
            return { text: `Work ${workId} attempt binding is missing.`, isError: true };
          }
          if (isExecutorProjection) {
            scheduleWorkSync(host);
            return {
              text: `Asked remote caller about work ${res.work.id} attempt ${waitingAttempt} (round ${res.work.askCount}/2); waiting for remote answer. Yielding turn until answered.`,
              yieldTurn: true,
            };
          }
          let delivered: "steered" | "turn" | "skipped" | "unconfirmed";
          try {
            delivered = await host.deliverToCaller({
              work: res.work,
              fromBotId: workerId,
              fromBotName: workerName,
              input: `[Ask-Back on Work ${res.work.id} from ${workerName}]: ${res.work.question}
Attempt ${waitingAttempt}.
Reply via answer_work(work_id="${res.work.id}", attempt_id="${waitingAttempt}", answer="...") to resume.`,
              steerIfBusy: true,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return {
              text: `ask_back delivery for work ${workId} attempt ${waitingAttempt} is unconfirmed (result unknown: ${message}); do not resend it. Work remains waiting_ask and continues to accept the original answer via answer_work(work_id="${res.work.id}", attempt_id="${waitingAttempt}", answer="...").`,
              yieldTurn: true,
            };
          }
          if (delivered === "skipped") {
            const rolledBack = host.coordination.revertWaitingAsk(workId, waitingAttempt);
            if (!rolledBack.ok) {
              return {
                text: `Caller Bot unavailable, but ask_back rollback for work ${workId} attempt ${waitingAttempt} failed: ${rolledBack.error ?? "unknown state"}`,
                isError: true,
              };
            }
            return {
              text: `Caller Bot unavailable; ask_back for work ${workId} attempt ${waitingAttempt} was not delivered and waiting state was rolled back.`,
              isError: true,
            };
          }
          if (delivered !== "steered" && delivered !== "turn") {
            return {
              text: `ask_back delivery for work ${workId} attempt ${waitingAttempt} is unconfirmed (result unknown); do not resend it. Work remains waiting_ask and continues to accept the original answer via answer_work(work_id="${res.work.id}", attempt_id="${waitingAttempt}", answer="...").`,
              yieldTurn: true,
            };
          }

          return {
            text: `Asked caller about work ${res.work.id} attempt ${waitingAttempt} (round ${res.work.askCount}/2). Yielding turn until answered.`,
            yieldTurn: true,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ work_id: string; attempt_id: string; answer: string }>(
      {
        name: "answer_work",
        capability: "team-collab",
        description:
          "Answer a worker Bot's ask_back() question so it resumes execution. Requires the exact work_id and attempt_id from the Ask-Back message.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Answer a worker Bot's ask_back question with the exact work_id and attempt_id.",
        parameters: {
          type: "object",
          properties: {
            work_id: { type: "string" },
            attempt_id: { type: "string" },
            answer: { type: "string" },
          },
          required: ["work_id", "attempt_id", "answer"],
        },
        execute: async (args, tctx) => {
          const callerId = String(tctx.botId ?? "").trim();
          if (!callerId) return { text: "Trusted caller identity unavailable.", isError: true };
          try {
            const result = await executeWorkCommand(
              host,
              { botId: callerId, lifelineKey: String(tctx.lifelineKey ?? "").trim() },
              {
                action: "answer",
                workId: String(args.work_id ?? ""),
                attemptId: String(args.attempt_id ?? ""),
                answer: String(args.answer ?? ""),
              },
            );
            const attemptId = result.work.attemptId ?? "";
            return {
              text: result.remote
                ? `Answer for work ${result.work.id} attempt ${attemptId} queued for remote delivery; confirmation pending.`
                : `Sent answer for work ${result.work.id}; worker resumed on attempt ${attemptId}.`,
            };
          } catch (err) {
            return { text: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ work_id: string; attempt_id: string; reason?: string }>(
      {
        name: "cancel_work",
        capability: "team-collab",
        description:
          "Cancel an exact delegated work attempt (work_id + attempt_id), retract pending inbox steers tied to it, and stop only that attempt if it is actively running.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, destructiveHint: true },
        promptSnippet: "Cancel delegated work, retract inbox steers, and stop active worker if running it.",
        parameters: {
          type: "object",
          properties: {
            work_id: { type: "string" },
            attempt_id: { type: "string", description: "Exact current attempt id of the work." },
            reason: { type: "string" },
          },
          required: ["work_id", "attempt_id"],
        },
        execute: async (args, tctx) => {
          const actorId = String(tctx.botId ?? "").trim();
          if (!actorId) return { text: "Trusted caller identity unavailable.", isError: true };
          const attemptId = String(args.attempt_id ?? "").trim();
          try {
            const result = await executeWorkCommand(
              host,
              { botId: actorId, lifelineKey: String(tctx.lifelineKey ?? "").trim() },
              {
                action: "cancel",
                workId: String(args.work_id ?? ""),
                attemptId,
                reason: args.reason,
              },
            );
            if (result.outcome === "cancelled" || result.outcome === "already_cancelled") {
              return { text: result.text ?? `Cancelled work ${result.work.id} attempt ${attemptId}.` };
            }
            return {
              text: result.text ?? `Cancellation of work ${result.work.id} attempt ${attemptId} is unconfirmed.`,
              isError: true,
            };
          } catch (err) {
            return { text: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      to: string;
      note: string;
      mode?: "silent" | "steer" | "wake";
    }>(
      {
        name: "note_bot",
        capability: "team-collab",
        description:
          "Send a lightweight one-way message to another non-private Bot: mode='silent' (default, zero-wake FYI for next waking turn), 'steer' (live mid-turn inbox injection only when busy; an idle, unsupported, or rejected steer returns an error and never writes a note or wakes the target), or 'wake' (steer when busy and supported; only explicit non-execution falls back to an independent wake turn). Unconfirmed injection returns an error and must not be resent.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Send a one-way note/steer/wake with explicit delivery outcomes.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target Bot name or ID." },
            note: { type: "string", description: "Concise message or FYI update." },
            mode: {
              type: "string",
              enum: ["silent", "steer", "wake"],
              description: "Delivery mode (default 'silent'). 'steer' requires live injection and rejects idle/unsupported/unconfirmed cases without writing a note or waking; 'wake' starts a new turn only on explicit non-execution.",
            },
          },
          required: ["to", "note"],
        },
        execute: async (args, tctx) => {
          const fromId = String(tctx.botId ?? "").trim();
          if (!fromId) return { text: "Trusted caller identity unavailable.", isError: true };
          if (
            "goal" in args ||
            "work_id" in args ||
            "deliver_to" in args ||
            "verify" in args ||
            "owner_quote" in args ||
            "acceptance_criteria" in args ||
            "constraints" in args ||
            "delegation_depth" in args
          ) {
            return {
              text: "Message tools do not accept delegation parameters.",
              isError: true,
            };
          }
          const fromName = host.bots.get(fromId)?.name ?? fromId;
          const toRef = typeof args.to === "string" ? args.to.trim() : "";
          const target = host.findBotByRef(toRef);
          if (!target) return { text: `Bot "${toRef}" not found.`, isError: true };
          if (target.private) {
            return { text: `Cannot note Private Bot "${target.name}".`, isError: true };
          }
          if (typeof args.note !== "string") {
            return { text: "note must be a string.", isError: true };
          }
          const noteText = args.note.trim();
          if (!noteText) {
            return { text: "Note content cannot be empty.", isError: true };
          }
          const rawMode: unknown = args.mode;
          let mode: "silent" | "steer" | "wake";
          if (rawMode === undefined) {
            mode = "silent";
          } else if (
            rawMode === "silent" ||
            rawMode === "steer" ||
            rawMode === "wake"
          ) {
            mode = rawMode;
          } else {
            return {
              text: `Invalid note mode "${String(rawMode)}"; expected silent, steer, or wake.`,
              isError: true,
            };
          }
          const dmKey = `dm:${target.id}`;
          const busy = host.ctx.lifeline.isBusy(dmKey);
          if (mode === "steer" && !busy) {
            return {
              text: `Steer to ${target.name} was not executed (reason=idle); no note was written.`,
              isError: true,
            };
          }

          if ((mode === "steer" || mode === "wake") && busy) {
            let steerRes: { accepted: boolean; messageId?: string; reason?: string };
            try {
              steerRes = await host.ctx.lifeline.steer(
                dmKey,
                wrapSystemReminder(`[Live Steer from ${fromName}]: ${noteText}`),
                {
                  platform: "team",
                  origin: "peer",
                  kind: "system-reminder",
                  source: "team",
                  fromBotId: fromId,
                },
              );
            } catch (err) {
              return {
                text: `Steer delivery to ${target.name} is unconfirmed (${err instanceof Error ? err.message : String(err)}); do not resend.`,
                isError: true,
              };
            }
            if (steerRes.accepted) {
              return {
                text: `Steered message live into ${target.name}'s active turn${steerRes.messageId ? ` (#${steerRes.messageId.slice(0, 8)})` : ""}.`,
              };
            }
            const reason = steerRes.reason;
            const explicitNotExecuted =
              reason === "idle" ||
              reason === "unsupported" ||
              reason === "attachments" ||
              reason === "rejected";
            if (!explicitNotExecuted) {
              return {
                text: `Steer delivery to ${target.name} is unconfirmed (reason=${String(reason ?? "missing")}); do not resend.`,
                isError: true,
              };
            }
            if (mode === "steer") {
              return {
                text: `Steer to ${target.name} was not executed (reason=${reason}); no note was written.`,
                isError: true,
              };
            }
          }

          if (mode === "wake") {
            void host.ctx.lifeline
              .sendTurn({
                lifelineKey: dmKey,
                bot: target,
                isMainBot: host.isMainBot(target.id),
                isGroup: false,
                platform: "team",
                channelId: dmKey,
                userId: fromId,
                userName: fromName,
                isOwner: false,
                triggerSource: "peer",
                injectAsSystemReminder: true,
                systemReminderSource: "team",
                input: `[Team Ping from ${fromName}]: ${noteText}`,
                extraPromptSection: host.getExtraPromptForBot(target.id),
                disabledTools: host.getDisabledToolsForBot(target.id),
                preTurnNotices: host.consumePendingNotesForBot(target.id),
              })
              .catch(() => undefined);
            return {
              text: `Woke ${target.name} with message.`,
            };
          }

          if (mode === "steer") {
            return {
              text: `Steer to ${target.name} was not executed; no note was written.`,
              isError: true,
            };
          }
          host.coordination.addNote(target.id, fromId, noteText);
          return {
            text: `Left silent note for ${target.name} (delivered on next waking turn).`,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ bot: string; reason: string }>(
      {
        name: "stop_bot",
        capability: "team-admin",
        description:
          "Emergency-stop a running non-private Bot, clear its queued turns, and cancel open works (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, destructiveHint: true },
        promptSnippet: "Emergency-stop a running Bot (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            bot: { type: "string" },
            reason: { type: "string" },
          },
          required: ["bot", "reason"],
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return { text: "Only a Main Bot can stop another Bot.", isError: true };
          }
          const target = host.findBotByRef(String(args.bot ?? ""));
          if (!target) return { text: `Bot "${args.bot}" not found.`, isError: true };
          if (target.private) {
            return { text: `Cannot stop Private Bot "${target.name}".`, isError: true };
          }
          const targetUuid = botUuid(host, target.id);
          const selectedWorks = host.coordination
            .listOpenWorksForBot(target.id)
            .filter((w) => w.remoteRole !== "origin")
            .map((w) => ({
              workId: w.id,
              attemptId: w.attemptId ?? "",
              calleeUuid: w.calleeUuid,
            }));
          let interrupted = false;
          let stopError = "";
          try {
            const stopRes = await host.ctx.lifeline.stopTurn(`dm:${target.id}`, {
              clearQueue: false,
            });
            interrupted = stopRes.cancelled;
          } catch (err) {
            stopError = err instanceof Error ? err.message : String(err);
          }
          let cancelledWorks = 0;
          let alreadyCancelled = 0;
          let unconfirmedWorks = 0;
          let rejectedWorks = 0;
          let retractedMsgs = 0;
          const pendingDetails: string[] = [];
          for (const selected of selectedWorks) {
            if (!targetUuid || !sameUuid(selected.calleeUuid, targetUuid)) {
              rejectedWorks++;
              pendingDetails.push(
                `Work ${selected.workId}: callee UUID does not match this Bot.`,
              );
              continue;
            }
            const result = await cancelLocalWorkAttempt(
              host,
              selected.workId,
              selected.attemptId,
              args.reason,
            );
            if (result.outcome === "cancelled") {
              cancelledWorks++;
              retractedMsgs += result.retracted;
            } else if (result.outcome === "already_cancelled") {
              alreadyCancelled++;
            } else if (result.outcome === "unconfirmed") {
              unconfirmedWorks++;
              pendingDetails.push(result.text);
            } else {
              rejectedWorks++;
              pendingDetails.push(result.text);
            }
          }
          if (interrupted || cancelledWorks > 0) {
            host.coordination.addNote(
              target.id,
              actorId,
              `Stopped by Main Bot: ${args.reason}`,
            );
          }
          const pendingText = pendingDetails.length
            ? `; pending=${pendingDetails.join(" | ")}`
            : "";
          const stopErrorText = stopError ? `; normalStopError=${stopError}` : "";
          const hasFailure = unconfirmedWorks > 0 || rejectedWorks > 0 || Boolean(stopError);
          const didStopAnything = interrupted || cancelledWorks > 0 || alreadyCancelled > 0;
          const summary = `interrupted=${interrupted}, clearedQueue=0, cancelledWorks=${cancelledWorks}, unconfirmedWorks=${unconfirmedWorks}, alreadyCancelled=${alreadyCancelled}, rejectedWorks=${rejectedWorks}, retractedInbox=${retractedMsgs}${stopErrorText}${pendingText}`;
          if (hasFailure) {
            return {
              text: `Stop of "${target.name}" is incomplete (${summary}).`,
              isError: true,
            };
          }
          if (didStopAnything) {
            return { text: `Stopped "${target.name}" (${summary}).` };
          }
          return { text: `Nothing running for "${target.name}" (${summary}).` };
        },
      },
      host.ctx,
    );
}
