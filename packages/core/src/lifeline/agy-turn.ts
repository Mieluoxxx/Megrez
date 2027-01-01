import type { Context } from "cordis";
import { isSystemReminderText, unwrapSystemReminder, wrapSystemReminder } from "../delegation.js";
import { isSessionNotFoundError, memoryNotices, type EngineTurn, type TurnOutcome } from "./turn.js";

export async function executeAgyTurn(
  ctx: Context,
  turn: EngineTurn,
  cwd: string,
): Promise<TurnOutcome> {
  const { req, sessionId, partNumber, hookResult, model, origin } = turn;
  if (!ctx.lifeline?.isActiveSessionBinding("agy", req.lifelineKey, sessionId, req.bot.id)) {
    throw new Error(`Agy session binding is missing or does not match lifeline "${req.lifelineKey}"`);
  }
  const recallQuery = unwrapSystemReminder(hookResult.input);
  const rendered = await ctx.agentPrompts.render("agy", sessionId);
  const notices = [
    ...rendered.map((section) => ({ source: section.id, text: section.content ?? "" })),
    ...(req.preTurnNotices ?? []),
    ...hookResult.promptSections.map((s) => ({ source: `hook:${s.id}`, text: s.content })),
    ...hookResult.preTurnNotices,
    ...memoryNotices(ctx, turn, recallQuery.trim() ? recallQuery : undefined),
  ];
  const injectReminder = req.injectAsSystemReminder || isSystemReminderText(hookResult.input);
  const reminderNotice = injectReminder && hookResult.input.trim()
    ? { source: req.systemReminderSource ?? "delegation", text: wrapSystemReminder(hookResult.input) }
    : undefined;
  if (reminderNotice) notices.push(reminderNotice);
  const result = await ctx.agy.runTurn({
    sessionId,
    cwd,
    input: reminderNotice ? "" : hookResult.input,
    notices: notices.map((n) => n.text).filter(Boolean).join("\n\n"),
    origin,
    ...(reminderNotice ? { reminderNotice } : {}),
    images: req.images,
    model: model.model,
    reasoningEffort: model.reasoningEffort,
    sink: req.sink,
  });
  if (result.error && turn.canRetry && isSessionNotFoundError(result.error)) return { kind: "missing" };
  return {
    kind: "done",
    result: {
      lifelineKey: req.lifelineKey,
      partNumber,
      sessionId,
      text: result.text,
      reason: result.error ? "error" : result.reason,
      ...(result.error ? { error: result.error } : {}),
    },
  };
}
