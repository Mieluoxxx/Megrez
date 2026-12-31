import type { ServerResponse } from "node:http";
import type { ImageAttachment } from "@mizar/sdk";
import type { Context } from "cordis";
import type { TurnSink } from "../turn-sink.js";
import type { ControlApprovals } from "./approvals.js";
import { resolveControlBot } from "./bots.js";

function streamSink(emit: (event: Record<string, unknown>) => void): TurnSink {
  return {
    onStepStart: ({ step, turn }) => emit({ type: "step_start", step, turn }),
    onStepEnd: ({ step, outcome }) => emit({ type: "step_end", step, outcome }),
    onTextDelta: (text) => emit({ type: "delta", text }),
    onReasoningDelta: (text) => emit({ type: "reasoning_delta", text }),
    onToolCall: ({ callId, name, arguments: args }) => emit({ type: "tool_call", callId, name, arguments: args }),
    onToolUpdate: ({ toolCallId, name, preview }) => emit({ type: "tool_update", callId: toolCallId, name, preview }),
    onToolResult: ({ toolCallId, name, isError, blocked, content }) => emit({
      type: "tool_result", callId: toolCallId, name, isError, blocked,
      content: isError || blocked ? content.slice(0, 300) : undefined,
    }),
    onTurnNotice: ({ severity, text }) => emit({ type: "turn_notice", severity, text }),
    onRetry: ({ attempt, maxAttempts, delayMs, reason }) => emit({ type: "retry", attempt, maxAttempts, delayMs, reason }),
    onSteerApplied: ({ text }) => emit({ type: "steer_applied", text }),
    onHandoffStart: ({ trigger, tokensBefore }) => emit({ type: "handoff_start", trigger, tokensBefore }),
    onHandoffEnd: ({ outcome, tokensBefore, tokensAfter, title }) => emit({
      type: "handoff_end", outcome, tokensBefore, tokensAfter, title,
    }),
    onJobStarted: ({ job }) => emit({ type: "job_started", jobId: job.id, label: job.label }),
    onJobFinished: ({ job }) => emit({
      type: "job_finished", jobId: job.id, label: job.label, status: job.status, exitCode: job.exitCode,
    }),
    onError: (message) => emit({ type: "error", message }),
    finish: (text) => {
      emit({ type: "done", text });
      return true;
    },
  };
}

export function controlTurn(ctx: Context, bot: ReturnType<typeof resolveControlBot>) {
  return {
    lifelineKey: `dm:${bot.id}`,
    bot,
    isMainBot: ctx.team?.isMainBot(bot.id),
    isGroup: false,
    platform: "cli",
    channelId: "cli:control",
    userId: "local",
    userName: "Owner",
    isOwner: true,
    extraPromptSection: ctx.team?.getExtraPromptForBot(bot.id),
    disabledTools: ctx.team?.getDisabledToolsForBot(bot.id),
  };
}

export async function streamChat(
  ctx: Context,
  res: ServerResponse,
  body: Record<string, unknown>,
  isResume: boolean,
  approvals: ControlApprovals,
) {
  const rawInput = String(body.input ?? "").trim();
  const rawImages = Array.isArray(body.images) ? body.images : [];
  const images: ImageAttachment[] = rawImages
    .filter(
      (img): img is ImageAttachment =>
        Boolean(img) &&
        typeof img === "object" &&
        typeof (img as ImageAttachment).mediaType === "string" &&
        typeof (img as ImageAttachment).data === "string" &&
        (img as ImageAttachment).data.length > 0,
    )
    .slice(0, 6);
  const input = rawInput || (images.length > 0 ? "请查看附带的图片。" : "");
  if (!isResume && !input) throw new Error("input or images is required");
  const bot = resolveControlBot(ctx, body.bot);

  res.on("error", () => undefined);
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "no-store",
  });
  const emit = (ev: Record<string, unknown>) => {
    if (!res.writableEnded && !res.destroyed && res.writable) {
      try {
        res.write(`${JSON.stringify(ev)}\n`);
      } catch {
        return;
      }
    }
  };
  const sink = streamSink(emit);
  if (body.interactiveApproval === true) {
    sink.requestApproval = (reason, signal) => approvals.ask(res, reason, signal);
  }
  const baseReq = {
    ...controlTurn(ctx, bot),
    preTurnNotices: ctx.team?.consumePendingNotesForBot(bot.id),
    sink,
  };

  const result = isResume
    ? await ctx.lifeline.resumeTurn(baseReq)
    : await ctx.lifeline.sendTurn({
        ...baseReq,
        input: `[via cli · role:owner] ${input}`,
        ...(images.length > 0 ? { images } : {}),
      });
  if (!res.writableEnded && !res.destroyed) {
    emit({
      type: "end",
      partNumber: result.partNumber,
      reason: result.reason,
      canResume: result.canResume,
      error: result.error,
    });
    res.end();
  }
}
