import { h } from "@megrez/core";
import type { Session } from "@megrez/core";

import { sanitizeSpeechText } from "./client.js";
import type { FishVoiceMode } from "./types.js";

export type InboundVoiceIntent = "TEXT_ONLY" | "MUST_VOICE" | "AUTO_CANDIDATE";

export interface OutboundVoiceDecision {
  action: "send_text" | "send_voice" | "suppress_text";
  reason: string;
  spokenText?: string;
}

const EXPLICIT_VOICE_REQUEST_RE =
  /(?:发(?:一条|个|段)?语音|用语音(?:说|回|发|讲|聊)|语音(?:回复|说|发|讲|喊|叫|哄|晚安|早安)|(?:张口|开口)(?:说|讲)|(?:给我|帮我|麻烦)?(?:念|读)(?:一下|一遍|出来|给我听)|想听你(?:说话|的声音|喊|念|唱)|说句话听听|说给我听)/i;

const RESEARCH_OR_STRUCTURED_TOOL_PREFIXES = [
  "github_",
  "web_fetch",
  "mcp__exa__",
  "mcp__deepwiki__",
  "qq_history",
  "qq_group_",
  "qq_raw",
  "bash",
  "read",
  "grep",
  "find",
  "write",
  "edit",
  "codemode",
  "delegate_work",
];

function isResearchOrHeavyTool(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return RESEARCH_OR_STRUCTURED_TOOL_PREFIXES.some((p) => lower.startsWith(p));
}

function hasIncomingAudio(session: Session): boolean {
  const els = session.elements ?? [];
  return h.select(els, "audio").length > 0;
}

/**
 * Stage 1 (Inbound, 0ms): classify the user's turn into a coarse voice intent tier
 * without touching the LLM prompt cache.
 */
export function classifyInboundVoiceIntent(opts: {
  session: Session;
  rawText: string;
  isOwner: boolean;
  ownerOnly: boolean;
  mode: FishVoiceMode;
}): InboundVoiceIntent {
  if (opts.mode === "off") return "TEXT_ONLY";
  if (opts.ownerOnly && !opts.isOwner) return "TEXT_ONLY";

  if (hasIncomingAudio(opts.session) || EXPLICIT_VOICE_REQUEST_RE.test(opts.rawText)) {
    return "MUST_VOICE";
  }
  if (opts.mode === "manual") {
    return "TEXT_ONLY";
  }
  return "AUTO_CANDIDATE";
}

function looksTechnicalOrStructured(rawText: string): boolean {
  if (/```/.test(rawText)) return true;
  if (/https?:\/\/\S+/i.test(rawText)) return true;
  // Markdown headings, tables, or multi-item bulleted/numbered lists
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.some((l) => /^#{1,6}\s/.test(l) || /^\|.+\|$/.test(l))) return true;
  const listLineCount = lines.filter((l) => /^([-*•]|\d+[.)、])\s+/.test(l)).length;
  if (listLineCount >= 2) return true;
  // File paths, shell flags, JSON/code punctuation density
  if (/(?:\/[\w.-]+){2,}/.test(rawText)) return true;
  if (/\{[\s\S]*":/.test(rawText)) return true;
  return false;
}

/**
 * Strip parenthetical stage directions (e.g. `（递过茶杯）`, `*叹气*`) from ordinary
 * text replies before auto-converting to spoken voice so TTS doesn't read narrations aloud.
 * Keeps Fish Audio S3 English emotion tags like `(sighing)` or `(laughing)`.
 */
export function stripStageDirectionsForTts(rawText: string): string {
  return sanitizeSpeechText(
    rawText
      .replace(/（[^）]{1,40}）/g, " ")
      .replace(/【[^】]{1,40}】/g, " ")
      .replace(/\*[^*\n]{1,40}\*/g, " "),
  );
}

/**
 * Stage 3 (Outbound, 0ms deterministic gate): inspect final `replyText` and `usedTools`
 * after the LLM completes to decide whether to deliver as text, convert to voice, or
 * suppress a redundant trailing text bubble.
 */
export function decideOutboundModality(opts: {
  mode: FishVoiceMode;
  inboundIntent: InboundVoiceIntent;
  replyText: string;
  usedTools: string[];
  isOwner: boolean;
  ownerOnly: boolean;
  smartMaxChars: number;
  readAloudMaxChars: number;
  smartVoiceRatio: number;
  contentTypes?: string[];
  randomValue?: number;
}): OutboundVoiceDecision {
  const { mode, inboundIntent, replyText, usedTools } = opts;

  if (mode === "off" || (opts.ownerOnly && !opts.isOwner)) {
    return { action: "send_text", reason: "disabled_or_not_owner" };
  }

  if (
    opts.contentTypes?.includes("x_tweet") &&
    inboundIntent !== "MUST_VOICE"
  ) {
    return { action: "send_text", reason: "structured_content:x_tweet" };
  }

  // 1. If the LLM already explicitly called `speak_voice` during this turn:
  //    suppress short redundant text echoes, but preserve genuine supplementary text (links/lists/long details).
  if (usedTools.includes("speak_voice")) {
    const cleanLen = sanitizeSpeechText(replyText).length;
    if (!looksTechnicalOrStructured(replyText) && cleanLen <= 60) {
      return { action: "suppress_text", reason: "already_spoke_via_tool" };
    }
    return { action: "send_text", reason: "already_spoke_with_rich_supplement" };
  }

  if (inboundIntent === "TEXT_ONLY") {
    return { action: "send_text", reason: "inbound_text_only" };
  }

  // 2. Hard text-only guardrails: research/heavy tools, structured/code/URL output, or overly long text
  const hitHeavyTool = usedTools.find(isResearchOrHeavyTool);
  if (hitHeavyTool && inboundIntent !== "MUST_VOICE") {
    return { action: "send_text", reason: `used_heavy_tool:${hitHeavyTool}` };
  }

  if (looksTechnicalOrStructured(replyText)) {
    return { action: "send_text", reason: "structured_or_technical_content" };
  }

  const spokenText = stripStageDirectionsForTts(replyText);
  if (!spokenText || spokenText.length < 2) {
    return { action: "send_text", reason: "no_speakable_text" };
  }

  const maxAllowedChars =
    inboundIntent === "MUST_VOICE" || mode === "always"
      ? opts.readAloudMaxChars
      : opts.smartMaxChars;

  if (spokenText.length > maxAllowedChars) {
    return {
      action: "send_text",
      reason: `too_long(${spokenText.length}>${maxAllowedChars})`,
    };
  }

  // 3. Explicit voice request or `always` mode -> 100% convert to voice
  if (inboundIntent === "MUST_VOICE" || mode === "always") {
    return {
      action: "send_voice",
      reason: inboundIntent === "MUST_VOICE" ? "must_voice" : "mode_always",
      spokenText,
    };
  }

  // 4. `smart` mode short casual chat -> apply configurable voice ratio (default 0.65)
  const ratio = Math.min(1, Math.max(0, opts.smartVoiceRatio));
  const roll = opts.randomValue ?? Math.random();
  if (roll < ratio) {
    return {
      action: "send_voice",
      reason: `smart_casual(len=${spokenText.length},roll=${roll.toFixed(2)}<${ratio})`,
      spokenText,
    };
  }

  return {
    action: "send_text",
    reason: `smart_casual_text(roll=${roll.toFixed(2)}>=${ratio})`,
  };
}
