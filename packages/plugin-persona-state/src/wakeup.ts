import {
  callGeminiWakeupDecision,
  resolveDecisionEndpoint,
  type DecisionEvalResult,
  type MegrezBotConfig,
  type MegrezInputGuardConfig,
} from "@megrez/core";

import type { WakeupConfig } from "./types.js";

export interface StickyEntry {
  botId: string;
  roomId: string;
  userId: string;
  expiresAt: number;
  interveningOthers: number;
  lastBotReply: string;
}

export interface WakeupJudgeResult {
  shouldWake: boolean;
  reason: "keyword" | "sticky" | "quote";
  prob: number;
  threshold: number;
  choice: "should_reply" | "ignore" | "fast_path" | "fallback";
  moderation?: DecisionEvalResult;
  latencyMs: number;
  error?: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiWord(s: string): boolean {
  return /^[a-z0-9_-]+$/i.test(s);
}

/**
 * Matches a keyword anywhere in the message:
 * - ASCII words (e.g. "saki") require word boundaries so "nagasaki" does not match.
 * - CJK / non-ASCII keywords (e.g. "小助手", "助手") match anywhere as case-insensitive substring.
 */
export function findMatchedKeyword(
  rawText: string,
  keywords: string[],
): string | null {
  const text = rawText.trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    const clean = kw.trim();
    if (!clean) continue;
    if (isAsciiWord(clean)) {
      const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(clean)}(?![a-z0-9_])`, "i");
      if (re.test(text)) return clean;
    } else if (lower.includes(clean.toLowerCase())) {
      return clean;
    }
  }
  return null;
}

/** True when the message is literally just calling the bot's name (e.g. "小助手" / "小助手？" / "助手!"). */
export function isBareKeywordCall(rawText: string, keywords: string[]): boolean {
  const cleaned = rawText
    .trim()
    .replace(/^@+/, "")
    .replace(/[？?！!。，,、.~～…\s]+$/g, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return false;
  return keywords.some((k) => k.trim().toLowerCase() === cleaned);
}

/** Legacy strict prefix regex used as a safe fallback if Decision 1 is unavailable/times out. */
export function matchesStrictPrefixFallback(
  rawText: string,
  keywords: string[],
): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  return keywords.some((kw) => {
    const clean = kw.trim();
    if (!clean) return false;
    return new RegExp(`^@?${escapeRegExp(clean)}(?:[:,，：\\s]+|$)`, "i").test(
      trimmed,
    );
  });
}

export class SemanticWakeupEngine {
  readonly enabled: boolean;
  readonly stickyEnabled: boolean;
  readonly ownerStickyWindowMs: number;
  readonly memberStickyWindowMs: number;
  readonly stickyMaxIntervening: number;
  readonly ownerKeywordThreshold: number;
  readonly memberKeywordThreshold: number;
  readonly ownerStickyThreshold: number;
  readonly memberStickyThreshold: number;
  readonly ownerQuoteThreshold: number;
  readonly memberQuoteThreshold: number;
  readonly timeoutMs: number;
  private readonly explicitKeywords: string[];
  private readonly guardCfg: MegrezInputGuardConfig;
  private readonly stickies = new Map<string, StickyEntry>();

  constructor(cfg: WakeupConfig = {}, guardCfg: MegrezInputGuardConfig = {}) {
    this.enabled = cfg.enabled !== false;
    this.stickyEnabled = cfg.stickyEnabled !== false;
    this.ownerStickyWindowMs = Math.max(
      5,
      cfg.ownerStickyWindowSec ?? 60,
    ) * 1000;
    this.memberStickyWindowMs = Math.max(
      5,
      cfg.memberStickyWindowSec ?? 45,
    ) * 1000;
    this.stickyMaxIntervening = Math.max(0, cfg.stickyMaxIntervening ?? 3);
    this.ownerKeywordThreshold = cfg.ownerKeywordThreshold ?? 0.48;
    this.memberKeywordThreshold = cfg.memberKeywordThreshold ?? 0.72;
    this.ownerStickyThreshold = cfg.ownerStickyThreshold ?? 0.55;
    this.memberStickyThreshold = cfg.memberStickyThreshold ?? 0.78;
    this.ownerQuoteThreshold = cfg.ownerQuoteThreshold ?? 0.50;
    this.memberQuoteThreshold = cfg.memberQuoteThreshold ?? 0.62;
    this.timeoutMs = Math.max(1500, cfg.timeoutMs ?? 4000);
    this.explicitKeywords = (cfg.keywords ?? [])
      .map((k) => k.trim())
      .filter(Boolean);
    this.guardCfg = guardCfg;
  }

  get hasDecisionEndpoint(): boolean {
    return Boolean(resolveDecisionEndpoint(this.guardCfg));
  }

  resolveKeywords(
    bot: MegrezBotConfig,
    otherBotNames: Set<string>,
    globalAliases: string[] = [],
  ): string[] {
    if (this.explicitKeywords.length > 0) {
      return this.explicitKeywords;
    }
    const set = new Set<string>();
    if (bot.name) set.add(bot.name.trim());
    if (bot.id) set.add(bot.id.trim());
    for (const a of bot.aliases ?? []) {
      if (a.trim()) set.add(a.trim());
    }
    for (const g of globalAliases) {
      const clean = g.trim();
      if (clean && !otherBotNames.has(clean.toLowerCase())) {
        set.add(clean);
      }
    }
    return [...set];
  }

  private stickyKey(botId: string, roomId: string, userId: string): string {
    return `${botId}:${roomId}:${userId}`;
  }

  /** Called on every group message so intervening chatter from other users ages out active sticky windows. */
  observeRoomMessage(botId: string, roomId: string, speakerUserId: string): void {
    if (!this.stickyEnabled || this.stickies.size === 0) return;
    const now = Date.now();
    const prefix = `${botId}:${roomId}:`;
    for (const [k, entry] of this.stickies.entries()) {
      if (entry.expiresAt <= now) {
        this.stickies.delete(k);
        continue;
      }
      if (k.startsWith(prefix) && entry.userId !== speakerUserId) {
        entry.interveningOthers += 1;
        if (entry.interveningOthers > this.stickyMaxIntervening) {
          this.stickies.delete(k);
        }
      }
    }
  }

  getActiveSticky(
    botId: string,
    roomId: string,
    userId: string,
  ): StickyEntry | null {
    if (!this.stickyEnabled || !userId) return null;
    const key = this.stickyKey(botId, roomId, userId);
    const entry = this.stickies.get(key);
    if (!entry) return null;
    if (
      entry.expiresAt <= Date.now() ||
      entry.interveningOthers > this.stickyMaxIntervening
    ) {
      this.stickies.delete(key);
      return null;
    }
    return entry;
  }

  recordBotReply(
    botId: string,
    roomId: string,
    userId: string,
    isOwner: boolean,
    replyText: string,
  ): void {
    if (!this.stickyEnabled || !userId) return;
    const ttlMs = isOwner ? this.ownerStickyWindowMs : this.memberStickyWindowMs;
    const key = this.stickyKey(botId, roomId, userId);
    this.stickies.set(key, {
      botId,
      roomId,
      userId,
      expiresAt: Date.now() + ttlMs,
      interveningOthers: 0,
      lastBotReply: replyText.trim().slice(0, 260),
    });
  }

  clearSticky(botId: string, roomId: string, userId: string): void {
    if (!userId) return;
    this.stickies.delete(this.stickyKey(botId, roomId, userId));
  }

  clearAllForBot(botId: string): void {
    const prefix = `${botId}:`;
    for (const k of this.stickies.keys()) {
      if (k.startsWith(prefix)) this.stickies.delete(k);
    }
  }

  activeStickyCount(botId: string): number {
    const now = Date.now();
    const prefix = `${botId}:`;
    let count = 0;
    for (const [k, entry] of this.stickies.entries()) {
      if (entry.expiresAt <= now) {
        this.stickies.delete(k);
      } else if (k.startsWith(prefix)) {
        count += 1;
      }
    }
    return count;
  }

  async judge(opts: {
    reason: "keyword" | "sticky" | "quote";
    bot: MegrezBotConfig;
    keywords: string[];
    speakerName: string;
    speakerIsOwner: boolean;
    rawText: string;
    quotedBotMessage?: string;
    recentGroupLines?: string[];
    recentUserMessages?: string[];
    lastBotReply?: string;
    includeModeration?: boolean;
  }): Promise<WakeupJudgeResult> {
    const threshold =
      opts.reason === "keyword"
        ? opts.speakerIsOwner
          ? this.ownerKeywordThreshold
          : this.memberKeywordThreshold
        : opts.reason === "quote"
          ? opts.speakerIsOwner
            ? this.ownerQuoteThreshold
            : this.memberQuoteThreshold
          : opts.speakerIsOwner
            ? this.ownerStickyThreshold
            : this.memberStickyThreshold;

    // 0ms fast path for bare name ping (e.g. "小助手" / "小助手？")
    if (opts.reason === "keyword" && isBareKeywordCall(opts.rawText, opts.keywords)) {
      return {
        shouldWake: true,
        reason: "keyword",
        prob: 1,
        threshold,
        choice: "fast_path",
        latencyMs: 0,
      };
    }

    const endpoint = resolveDecisionEndpoint(this.guardCfg);
    if (!endpoint) {
      const fallbackWake =
        opts.reason === "quote" ||
        (opts.reason === "keyword" &&
          matchesStrictPrefixFallback(opts.rawText, opts.keywords));
      return {
        shouldWake: fallbackWake,
        reason: opts.reason,
        prob: fallbackWake ? 1 : 0,
        threshold,
        choice: "fallback",
        latencyMs: 0,
        error: "Decision 1 endpoint unavailable",
      };
    }

    try {
      const res = await callGeminiWakeupDecision({
        baseUrl: endpoint.baseUrl,
        apiKey: endpoint.apiKey,
        model: endpoint.model,
        botName: opts.bot.name,
        botAliases: opts.keywords,
        reason: opts.reason,
        speakerName: opts.speakerName,
        speakerIsOwner: opts.speakerIsOwner,
        text: opts.rawText,
        quotedBotMessage: opts.quotedBotMessage,
        recentGroupLines: opts.recentGroupLines,
        recentUserMessages: opts.recentUserMessages,
        lastBotReply: opts.lastBotReply,
        includeModeration: opts.includeModeration,
        timeoutMs: this.timeoutMs,
      });

      const shouldWake = res.shouldReplyProb >= threshold;
      return {
        shouldWake,
        reason: opts.reason,
        prob: res.shouldReplyProb,
        threshold,
        choice: res.choice,
        ...(res.moderation ? { moderation: res.moderation } : {}),
        latencyMs: res.latencyMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fallbackWake =
        opts.reason === "quote" ||
        (opts.reason === "keyword" &&
          matchesStrictPrefixFallback(opts.rawText, opts.keywords));
      return {
        shouldWake: fallbackWake,
        reason: opts.reason,
        prob: fallbackWake ? 1 : 0,
        threshold,
        choice: "fallback",
        latencyMs: 0,
        error: msg,
      };
    }
  }
}
