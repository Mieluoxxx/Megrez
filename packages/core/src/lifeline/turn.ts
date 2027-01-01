import type { ReasoningEffort } from "@mizar/sdk";
import type { Context } from "cordis";
import type { ActiveSessionMeta } from "../agent/session-context.js";
import type { LifelineTurnRequest, LifelineTurnResult } from "../lifeline.js";
import type { CombinedSessionHooks, LifelineTurnHookContext } from "../session-hooks.js";
import { hasValidChiefAppointment, isAppointedChief } from "../hooks.js";

export interface TurnModel {
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

export type TurnOutcome =
  | { kind: "missing" }
  | { kind: "overflow" }
  | { kind: "done"; result: LifelineTurnResult };

export function isSessionNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\bsession(?:\s+[\w.:-]+)?\s+not\s+found\b|\bunknown\s+session\b/i.test(msg);
}

function resolveTriggerSource(req: LifelineTurnRequest) {
  return (
    req.triggerSource ??
    (req.platform === "schedule"
      ? "schedule"
      : req.platform === "federation" || req.platform === "team"
        ? "peer"
        : req.platform === "hc"
          ? "system"
          : req.isGroup
            ? "room"
            : "user")
  );
}

function turnHookContext(
  ctx: Context,
  sessionId: string,
  req: LifelineTurnRequest,
  resume: boolean,
): LifelineTurnHookContext {
  const triggerSource = resolveTriggerSource(req);
  return {
    sessionId,
    lifelineKey: req.lifelineKey,
    bot: req.bot,
    hostId: ctx.federation?.hostId ?? "local",
    isMainBot: req.isMainBot,
    isGroup: req.isGroup,
    platform: req.platform,
    channelId: req.channelId,
    userId: req.userId,
    isOwner: req.isOwner,
    input: req.input,
    triggerSource,
    scheduleId: req.scheduleId,
    scheduleRunId: req.scheduleRunId,
    delegationDepth: req.delegationDepth,
    verifyMode: req.verifyMode,
    resume,
  };
}

interface TurnAttempt {
  req: LifelineTurnRequest;
  discovery: ActiveSessionMeta;
  sessionId: string;
  partNumber: number;
  resume: boolean;
  canRetry: boolean;
  model: TurnModel;
  userId?: string;
}

const chiefAuthorityByRequest = new WeakMap<
  LifelineTurnRequest,
  ActiveSessionMeta["chiefAuthority"] | null
>();

function turnChiefAuthority(
  ctx: Context,
  attempt: TurnAttempt,
  triggerSource: ReturnType<typeof resolveTriggerSource>,
  delegationRole: ActiveSessionMeta["delegationRole"],
): ActiveSessionMeta["chiefAuthority"] | undefined {
  const { req } = attempt;
  if (chiefAuthorityByRequest.has(req)) {
    return chiefAuthorityByRequest.get(req) ?? undefined;
  }
  if (!attempt.canRetry || attempt.resume) {
    chiefAuthorityByRequest.set(req, null);
    return undefined;
  }
  const resolved = resolveChiefAuthority(ctx, req, triggerSource, attempt.resume, delegationRole);
  chiefAuthorityByRequest.set(req, resolved ?? null);
  return resolved;
}

function resolveChiefAuthority(
  ctx: Context,
  req: LifelineTurnRequest,
  triggerSource: ReturnType<typeof resolveTriggerSource>,
  resume: boolean,
  delegationRole: ActiveSessionMeta["delegationRole"],
): ActiveSessionMeta["chiefAuthority"] | undefined {
  if (resume || req.isGroup || req.isOwner !== true || triggerSource !== "user") return undefined;
  if (delegationRole || req.delegatedWorkId || req.delegatedAttemptId) return undefined;
  if ((req.delegationDepth ?? 0) > 0 || req.verifyMode === true) return undefined;
  if (
    req.platform === "hc" ||
    req.platform === "schedule" ||
    req.platform === "federation" ||
    req.platform === "team" ||
    req.platform === "verify"
  ) return undefined;
  const team = ctx.team;
  const federation = ctx.federation;
  if (!team || !federation) return undefined;
  const appointment = {
    activeButlerAddress: federation.activeButlerAddress,
    activeButlerUuid: federation.activeButlerUuid,
    butlerEpoch: federation.butlerEpoch,
  };
  if (!hasValidChiefAppointment(appointment)) return undefined;
  const hostId = federation.hostId?.trim();
  const activeUuid = federation.activeButlerUuid?.trim();
  const epoch = federation.butlerEpoch;
  if (!hostId || !activeUuid || !Number.isInteger(epoch) || epoch <= 0) return undefined;
  if (team.isMainBot(req.bot.id) !== true) return undefined;
  const currentBot = team.getBot(req.bot.id);
  if (!currentBot) return undefined;
  const currentUuid = currentBot.uuid?.trim();
  const requestUuid = req.bot.uuid?.trim();
  if (
    !currentUuid ||
    !requestUuid ||
    currentUuid.toLowerCase() !== activeUuid.toLowerCase() ||
    requestUuid.toLowerCase() !== activeUuid.toLowerCase()
  ) return undefined;
  if (!isAppointedChief(`${currentBot.id}@${hostId}`, currentUuid, appointment)) return undefined;
  return { uuid: activeUuid, epoch };
}

export async function beginTurn(
  ctx: Context,
  attempt: TurnAttempt,
  hooks: CombinedSessionHooks,
  attached: Set<string>,
) {
  const { req, sessionId, resume } = attempt;
  const delegationRole: ActiveSessionMeta["delegationRole"] =
    req.delegatedWorkId && req.delegatedAttemptId
      ? "executor"
      : req.triggerSource === "peer" &&
          req.systemReminderSource === "delegation" &&
          !req.delegatedWorkId &&
          (req.delegationDepth ?? 0) < 1
        ? "responder"
        : undefined;
  const triggerSource = resolveTriggerSource(req);
  const chiefAuthority = turnChiefAuthority(ctx, attempt, triggerSource, delegationRole);
  const { chiefAuthority: _ignoredChiefAuthority, ...discovery } = attempt.discovery;
  const scope = {
    ...discovery,
    disabledTools: new Set(attempt.discovery.disabledTools),
    ...(req.verifyMode === true || req.triggerSource === "verify" ? { verifyMode: true } : {}),
    ...(req.delegationDepth !== undefined ? { delegationDepth: req.delegationDepth } : {}),
    ...(req.delegatedAttemptId !== undefined ? { delegatedAttemptId: req.delegatedAttemptId } : {}),
    ...(req.accountId !== undefined ? { accountId: req.accountId } : {}),
    ...(delegationRole ? { delegationRole } : {}),
    ...(chiefAuthority ? { chiefAuthority } : {}),
  };
  ctx.sessionContext.set(req.bot.engine ?? "mizar", sessionId, {
    ...scope,
    platform: req.platform,
    channelId: req.channelId,
    userId: req.userId,
    botId: req.bot.id,
    lifelineKey: req.lifelineKey,
    roomId: req.roomId,
    delegatedWorkId: req.delegatedWorkId,
    delegatedAttemptId: req.delegatedAttemptId,
    accountId: req.accountId,
    scheduleId: req.scheduleId,
    scheduleRunId: req.scheduleRunId,
  });
  const started = Date.now();
  const hookCtx = turnHookContext(ctx, sessionId, req, resume);
  if (!attached.has(sessionId)) {
    attached.add(sessionId);
    await hooks.onSessionAttach(hookCtx);
  }
  const hookResult = await hooks.beforeTurn(hookCtx);
  for (const name of hookResult.extraDisabledTools ?? []) scope.disabledTools.add(name);
  return {
    ...attempt,
    toolScope: scope,
    hookResult,
    memoryScope: {
      sessionId,
      botId: req.bot.id,
      userId: attempt.userId,
      roomId: req.isGroup ? req.roomId ?? req.channelId : undefined,
      isGroup: req.isGroup,
    },
    origin: hookCtx.triggerSource,
    afterTurn: (result: LifelineTurnResult) => hooks.afterTurn({
      ...hookCtx,
      input: hookResult.input,
      result,
      durationMs: Date.now() - started,
    }),
  };
}

export type EngineTurn = Awaited<ReturnType<typeof beginTurn>>;

export function memoryNotices(
  ctx: Context,
  turn: EngineTurn,
  query?: string,
) {
  const notices: Array<{ source: string; text: string }> = [];
  if (!ctx.megrezMemory) return notices;
  const scope = turn.memoryScope;
  const delta = ctx.megrezMemory.consumeDeltaNotice(scope);
  if (delta) notices.push({ source: "memory-delta", text: delta });
  if (query !== undefined) {
    const recall = ctx.megrezMemory.buildAutoRecallNotice({ ...scope, query });
    if (recall) notices.push({ source: "memory-recall", text: recall });
  }
  return notices;
}
