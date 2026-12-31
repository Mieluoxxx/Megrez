import type {
  AgentRetryEvent,
  AgentSteerAppliedEvent,
  AgentStepEndEvent,
  AgentStepStartEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentToolUpdateEvent,
  AgentTurnNoticeEvent,
  HandoffEndEvent,
  HandoffProgressEvent,
  HandoffStartEvent,
  ImageAttachment,
  JobEvent,
} from "@mizar/sdk";
import type { Session } from "./channel.js";

/**
 * Streaming output sink for AI Agent turns.
 * Adapters that support live incremental rendering (e.g., Telegram progressive message edits,
 * CLI stdout streaming) implement `createTurnSink` on their Koishi `Bot` instance.
 * Standard Koishi adapters (QQ OneBot, Discord, Feishu, Mock, etc.) automatically fall back
 * to `session.send(finalText)`.
 */
export interface TurnSink {
  requestApproval?(reason: string, signal: AbortSignal): Promise<boolean>;
  onStepStart?(event: AgentStepStartEvent): void;
  onStepEnd?(event: AgentStepEndEvent): void;
  onTextDelta?(delta: string): void;
  onReasoningDelta?(delta: string): void;
  onToolCall?(event: AgentToolCallEvent): void;
  onToolUpdate?(event: AgentToolUpdateEvent): void;
  onToolResult?(event: AgentToolResultEvent): void;
  onTurnNotice?(event: AgentTurnNoticeEvent): void;
  onRetry?(event: AgentRetryEvent): void;
  onSteerApplied?(event: AgentSteerAppliedEvent & { images?: readonly ImageAttachment[] }): void;
  onHandoffStart?(event: HandoffStartEvent): void;
  onHandoffProgress?(event: HandoffProgressEvent): void;
  onHandoffEnd?(event: HandoffEndEvent): void;
  onJobStarted?(event: JobEvent): void;
  onJobFinished?(event: JobEvent): void;
  onApprovalRequired?(event: { sessionId: string; requestId?: string; reason?: string }): void;
  onApprovalResolved?(event: { sessionId: string; requestId?: string; approved?: boolean }): void;
  onError?(message: string): void;
  /** Finalize the turn; returns true if the final text was already delivered via stream. */
  finish?(finalText: string): Promise<boolean> | boolean;
  abort?(reason?: string): Promise<void> | void;
}

export type TurnObserver = Omit<TurnSink, "finish" | "abort" | "requestApproval"> & {
  requestApproval?: never;
  finish?: never;
  abort?: never;
};

export const MEGREZ_TURN_SINK = Symbol.for("megrez.turnSink");

export interface StreamCapableBot {
  [MEGREZ_TURN_SINK]?: (session: Session) => TurnSink | Promise<TurnSink>;
}

export async function createTurnSinkForSession(
  session: Session,
): Promise<TurnSink | null> {
  const bot = session.bot as unknown as StreamCapableBot | undefined;
  const factory = bot?.[MEGREZ_TURN_SINK];
  if (typeof factory !== "function") return null;
  return await factory.call(bot, session);
}

/**
 * Fans out TurnSink callbacks across multiple sinks (e.g. caller adapter sink + global UI bridge observer).
 * Errors inside any observer sink are isolated so they never disrupt the turn or peer sinks.
 */
export function composeTurnSinks(
  sinks: readonly (TurnSink | null | undefined)[],
  observers: readonly TurnObserver[] = [],
): TurnSink | null {
  const deliveries = sinks.filter((s): s is TurnSink => Boolean(s));
  if (!observers.length && deliveries.length <= 1) return deliveries[0] ?? null;
  const active = [...deliveries, ...observers];
  const safeEach = (fn: (s: TurnSink) => void) => {
    for (const s of active) {
      try {
        fn(s);
      } catch {
        // Isolate observer sink failures from turn execution
      }
    }
  };
  return {
    requestApproval: deliveries.find((s) => s.requestApproval)?.requestApproval,
    onStepStart: (ev) => safeEach((s) => s.onStepStart?.(ev)),
    onStepEnd: (ev) => safeEach((s) => s.onStepEnd?.(ev)),
    onTextDelta: (d) => safeEach((s) => s.onTextDelta?.(d)),
    onReasoningDelta: (d) => safeEach((s) => s.onReasoningDelta?.(d)),
    onToolCall: (ev) => safeEach((s) => s.onToolCall?.(ev)),
    onToolUpdate: (ev) => safeEach((s) => s.onToolUpdate?.(ev)),
    onToolResult: (ev) => safeEach((s) => s.onToolResult?.(ev)),
    onTurnNotice: (ev) => safeEach((s) => s.onTurnNotice?.(ev)),
    onRetry: (ev) => safeEach((s) => s.onRetry?.(ev)),
    onSteerApplied: (ev) => safeEach((s) => s.onSteerApplied?.(ev)),
    onHandoffStart: (ev) => safeEach((s) => s.onHandoffStart?.(ev)),
    onHandoffProgress: (ev) => safeEach((s) => s.onHandoffProgress?.(ev)),
    onHandoffEnd: (ev) => safeEach((s) => s.onHandoffEnd?.(ev)),
    onJobStarted: (ev) => safeEach((s) => s.onJobStarted?.(ev)),
    onJobFinished: (ev) => safeEach((s) => s.onJobFinished?.(ev)),
    onApprovalRequired: (ev) => safeEach((s) => s.onApprovalRequired?.(ev)),
    onApprovalResolved: (ev) => safeEach((s) => s.onApprovalResolved?.(ev)),
    onError: (msg) => safeEach((s) => s.onError?.(msg)),
    finish: async (finalText) => {
      let delivered = false;
      for (const s of deliveries) {
        try {
          if (await s.finish?.(finalText)) delivered = true;
        } catch {
          // ignore
        }
      }
      return delivered;
    },
    abort: async (reason) => {
      for (const s of deliveries) {
        try {
          await s.abort?.(reason);
        } catch {
          // ignore
        }
      }
    },
  };
}
