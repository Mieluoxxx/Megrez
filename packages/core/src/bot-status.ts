/**
 * Canonical 5-state + execution substate model for Megrez Bot live status aggregation,
 * event-driven synchronization, and NSHerdr / Control Plane fleet transport.
 */

export type BotPrimaryState =
  | "needs_you"
  | "working"
  | "done"
  | "idle"
  | "offline";

export type BotDetailedStatus =
  | "waiting_approval"
  | "waiting_ask"
  | "blocked"
  | "error"
  | "working"
  | "queued"
  | "idle"
  | "offline";

export type BotExecutionSubstate = "think" | "work" | "speak";

export type BotAttentionSeverity = "warn" | "error";

export interface BotLiveStatusSnapshot {
  /** Fine-grained live status; never flattened to `"live"` by Control Plane. */
  status: BotDetailedStatus;
  /** Canonical primary bucket aligned with NSHerdr 5-state model. */
  primaryState: Exclude<BotPrimaryState, "offline">;
  /** Real-time execution substate while actively running (`think` | `work` | `speak`), null otherwise. */
  substate: BotExecutionSubstate | null;
  /** Number of concurrently executing sessions across dm:, task:, room:, group:, schedule:. */
  activeCount: number;
  /** Total queued turns across all sessions belonging to this bot. */
  queuedCount: number;
  /** Active session keys currently executing. */
  activeSessions: string[];
  /** Attention severity when `primaryState === "needs_you"`, else null. */
  severity: BotAttentionSeverity | null;
  /** Optional concise reason / question / error message. */
  reason?: string;
  /**
   * Timestamp (ms) of the latest substantive `dm:<botId>` completion.
   * Only updated by `dm:<botId>` turns with real user-facing output; excludes `task:*`, `room:*`,
   * `group:*`, `schedule:*`, `schedule_no_news`, `[PASS]`, cancelled, yielded, and errored turns.
   */
  dmDoneAt: number;
  /** Monotonic timestamp (ms) when this snapshot was produced. */
  updatedAt: number;
}

export interface BotStatusChangeEvent {
  botId: string;
  snapshot: BotLiveStatusSnapshot;
  previousStatus?: BotDetailedStatus;
  /** True when only execution substate changed while primary/detailed status stayed working. */
  substateOnly: boolean;
}

export function normalizeBotDetailedStatus(raw: unknown): BotDetailedStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (s) {
    case "waiting_approval":
    case "waiting_ask":
    case "blocked":
    case "error":
    case "working":
    case "queued":
    case "idle":
    case "offline":
      return s;
    case "streaming":
    case "running":
    case "busy":
    case "thinking":
    case "speaking":
      return "working";
    case "live":
    case "":
    default:
      return "idle";
  }
}

export function normalizeBotExecutionSubstate(raw: unknown): BotExecutionSubstate | null {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "think" || s === "thinking" || s === "reasoning") return "think";
  if (s === "work" || s === "working" || s === "tool") return "work";
  if (s === "speak" || s === "speaking" || s === "streaming") return "speak";
  return null;
}

export function derivePrimaryState(status: BotDetailedStatus): BotPrimaryState {
  switch (status) {
    case "waiting_approval":
    case "waiting_ask":
    case "blocked":
    case "error":
      return "needs_you";
    case "working":
    case "queued":
      return "working";
    case "offline":
      return "offline";
    case "idle":
    default:
      return "idle";
  }
}

export function deriveAttentionSeverity(status: BotDetailedStatus): BotAttentionSeverity | null {
  switch (status) {
    case "error":
      return "error";
    case "waiting_approval":
    case "waiting_ask":
    case "blocked":
      return "warn";
    default:
      return null;
  }
}

/**
 * Infers owning botId from well-known Megrez lifelineKey conventions when not explicitly mapped:
 * - `dm:<botId>` -> `<botId>`
 * - `dm:<platform>:<userId>:<botId>` -> `<botId>`
 * - `task:<botId>:<slug>` -> `<botId>`
 * - `room:<...>:<botId>` -> `<botId>`
 * - `group:<platform>:<channelId>:<botId>` -> `<botId>`
 */
export function inferBotIdFromLifelineKey(lifelineKey: string): string | null {
  const key = lifelineKey.trim();
  if (!key) return null;
  if (key.startsWith("dm:")) {
    const rest = key.slice("dm:".length);
    if (!rest) return null;
    const lastColon = rest.lastIndexOf(":");
    return lastColon >= 0 ? rest.slice(lastColon + 1) || null : rest;
  }
  if (key.startsWith("task:")) {
    const parts = key.split(":");
    return parts[1]?.trim() || null;
  }
  if (key.startsWith("room:") || key.startsWith("group:")) {
    const lastColon = key.lastIndexOf(":");
    return lastColon > 0 ? key.slice(lastColon + 1).trim() || null : null;
  }
  return null;
}

export function aggregateExecutionSubstates(
  substates: readonly BotExecutionSubstate[],
): BotExecutionSubstate | null {
  if (substates.length === 0) return null;
  if (substates.includes("speak")) return "speak";
  if (substates.includes("work")) return "work";
  return "think";
}

export function botStatusSignature(snapshot: {
  status?: unknown;
  primaryState?: unknown;
  substate?: unknown;
  activeCount?: unknown;
  queuedCount?: unknown;
  activeSessions?: unknown;
  severity?: unknown;
  reason?: unknown;
  statusReason?: unknown;
  dmDoneAt?: unknown;
}): string {
  const sessions = Array.isArray(snapshot.activeSessions)
    ? [...snapshot.activeSessions].map(String).sort().join(",")
    : "";
  const reason = snapshot.reason ?? snapshot.statusReason ?? "";
  return [
    String(snapshot.status ?? "idle"),
    String(snapshot.primaryState ?? ""),
    String(snapshot.substate ?? ""),
    String(Number(snapshot.activeCount ?? 0)),
    String(Number(snapshot.queuedCount ?? 0)),
    sessions,
    String(snapshot.severity ?? ""),
    String(reason),
    String(Number(snapshot.dmDoneAt ?? 0)),
  ].join("|");
}
