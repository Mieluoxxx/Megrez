import type { Context } from "cordis";
import { isSystemReminderText, unwrapSystemReminder, wrapSystemReminder } from "../delegation.js";
import { isContextOverflowError } from "../steward.js";
import { subscribeTurn } from "./mizar-stream.js";
import { isSessionNotFoundError, memoryNotices, type EngineTurn, type TurnOutcome } from "./turn.js";

async function runMizar(ctx: Context, turn: EngineTurn) {
  const { req, sessionId, model, hookResult, origin } = turn;
  const options = {
    sessionId,
    ...(model.provider ? { provider: model.provider } : {}),
    ...(model.model ? { model: model.model } : {}),
    ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
  };
  if (turn.resume) return ctx.mizar.client.resumeTurnAndWait(options);
  const reminder = req.injectAsSystemReminder || isSystemReminderText(hookResult.input);
  return ctx.mizar.client.runTurnAndWait({
    ...options,
    input: reminder && hookResult.input.trim() ? wrapSystemReminder(hookResult.input) : hookResult.input,
    ...(req.images?.length ? { images: req.images } : {}),
    metadata: {
      platform: req.platform,
      channelId: req.channelId,
      userId: req.userId,
      userName: req.userName,
      botId: req.bot.id,
      lifelineKey: req.lifelineKey,
      origin,
      ...(reminder ? { kind: "system-reminder", source: req.systemReminderSource ?? "delegation" } : {}),
    },
  });
}

export async function executeMizarTurn(
  ctx: Context,
  turn: EngineTurn,
  syncPrompts: () => Promise<void>,
): Promise<TurnOutcome> {
  const { req, sessionId, partNumber, hookResult, canRetry } = turn;
  try {
    await syncPrompts();
  } catch (err) {
    if (canRetry && isSessionNotFoundError(err)) return { kind: "missing" };
    throw err;
  }
  const notices = [
    ...(req.preTurnNotices ?? []),
    ...hookResult.preTurnNotices,
    ...memoryNotices(ctx, turn, turn.resume ? undefined : unwrapSystemReminder(req.input)),
  ];
  for (const { source, text } of notices) {
    await ctx.mizar.client.appendNotice({ sessionId, source, text });
  }
  const { usedTools, unsubscribe } = subscribeTurn(ctx.mizar.client, sessionId, req.sink);
  let completed;
  try {
    completed = await runMizar(ctx, turn);
  } catch (err) {
    if (canRetry && isSessionNotFoundError(err)) return { kind: "missing" };
    throw err;
  } finally {
    unsubscribe();
  }
  const error = completed.errorDetail?.message ??
    (completed.reason === "error" ? "Turn ended with error" : undefined);
  if (canRetry && error) {
    if (isSessionNotFoundError(error)) return { kind: "missing" };
    if (isContextOverflowError({ error, errorDetail: completed.errorDetail ?? undefined })) {
      await req.sink?.abort?.("Context window full — rolling over to next part...");
      return { kind: "overflow" };
    }
  }
  const text = completed.text ?? "";
  return {
    kind: "done",
    result: {
      lifelineKey: req.lifelineKey,
      partNumber,
      sessionId,
      text,
      reason: completed.reason,
      steps: completed.steps,
      error,
      canResume: completed.canResume,
      usedTools: [...usedTools],
    },
  };
}
