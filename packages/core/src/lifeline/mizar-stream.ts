import type { MizarService } from "../mizar.js";
import type { TurnSink } from "../turn-sink.js";

export function subscribeTurn(
  client: MizarService["client"],
  sessionId: string,
  sink?: TurnSink | null,
) {
  const usedTools = new Set<string>();
  const unsubs = [
    client.on("agent.tool_call", (ev) => {
      if (ev.sessionId !== sessionId) return;
      if (ev.name) usedTools.add(ev.name);
      sink?.onToolCall?.(ev);
    }),
  ];
  if (sink) {
    unsubs.push(
      client.on("agent.step_start", (ev) => {
        if (ev.sessionId === sessionId) sink.onStepStart?.(ev);
      }),
      client.on("agent.step_end", (ev) => {
        if (ev.sessionId === sessionId) sink.onStepEnd?.(ev);
      }),
      client.on("agent.text_delta", (ev) => {
        if (ev.sessionId === sessionId) sink.onTextDelta?.(ev.text);
      }),
      client.on("agent.reasoning_delta", (ev) => {
        if (ev.sessionId === sessionId) sink.onReasoningDelta?.(ev.text);
      }),
      client.on("agent.tool_update", (ev) => {
        if (ev.sessionId === sessionId) sink.onToolUpdate?.(ev);
      }),
      client.on("agent.tool_result", (ev) => {
        if (ev.sessionId === sessionId) sink.onToolResult?.(ev);
      }),
      client.on("agent.turn_notice", (ev) => {
        if (ev.sessionId === sessionId) sink.onTurnNotice?.(ev);
      }),
      client.on("agent.retry", (ev) => {
        if (ev.sessionId === sessionId) sink.onRetry?.(ev);
      }),
      client.on("agent.steer_applied", (ev) => {
        if (ev.sessionId === sessionId) sink.onSteerApplied?.(ev);
      }),
      client.on("handoff.start", (ev) => {
        if (ev.sessionId === sessionId) sink.onHandoffStart?.(ev);
      }),
      client.on("handoff.progress", (ev) => {
        if (ev.sessionId === sessionId) sink.onHandoffProgress?.(ev);
      }),
      client.on("handoff.end", (ev) => {
        if (ev.sessionId === sessionId) sink.onHandoffEnd?.(ev);
      }),
      client.on("job.started", (ev) => {
        if (ev.sessionId === sessionId) sink.onJobStarted?.(ev);
      }),
      client.on("job.finished", (ev) => {
        if (ev.sessionId === sessionId) sink.onJobFinished?.(ev);
      }),
    );
  }
  return {
    usedTools,
    unsubscribe() {
      for (const off of unsubs) off();
    },
  };
}
