import type { ReasoningEffort } from "@mizar/sdk";
import type { Context } from "cordis";
import type { ActiveSessionMeta } from "../agent/session-context.js";
import type { LifelineTurnRequest, LifelineTurnResult } from "../lifeline.js";
import type { CombinedSessionHooks, LifelineTurnHookContext } from "../session-hooks.js";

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

function turnHookContext(
  ctx: Context,
  sessionId: string,
  req: LifelineTurnRequest,
  resume: boolean,
): LifelineTurnHookContext {
  const triggerSource =
    req.triggerSource ??
    (req.platform === "schedule"
      ? "schedule"
      : req.platform === "federation" || req.platform === "team"
        ? "peer"
        : req.platform === "hc"
          ? "system"
          : req.isGroup
            ? "room"
            : "user");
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

export async function beginTurn(
  ctx: Context,
  attempt: TurnAttempt,
  hooks: CombinedSessionHooks,
  attached: Set<string>,
) {
  const { req, sessionId, resume } = attempt;
  const scope = { ...attempt.discovery, disabledTools: new Set(attempt.discovery.disabledTools) };
  ctx.sessionContext.set(req.bot.engine ?? "mizar", sessionId, {
    ...scope,
    platform: req.platform,
    channelId: req.channelId,
    userId: req.userId,
    botId: req.bot.id,
    lifelineKey: req.lifelineKey,
    roomId: req.roomId,
    delegatedWorkId: req.delegatedWorkId,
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
