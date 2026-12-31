import type { ReasoningEffort } from "@mizar/sdk";

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export function parseReasoningEffort(raw?: string): ReasoningEffort | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === "none" || s === "0") return "off";
  if ((VALID_REASONING_EFFORTS as readonly string[]).includes(s)) {
    return s as ReasoningEffort;
  }
  return null;
}

export interface ModelSelection {
  provider?: string;
  model?: string;
}

export function resolveBotModelKey(lifelineKey: string, botId?: string): string {
  const explicitBotId = botId?.trim();
  if (explicitBotId) {
    return `dm:${explicitBotId}`;
  }
  const lastColon = lifelineKey.lastIndexOf(":");
  if (lastColon <= 0 || lastColon >= lifelineKey.length - 1) {
    return lifelineKey;
  }
  return `dm:${lifelineKey.slice(lastColon + 1)}`;
}
