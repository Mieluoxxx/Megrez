import type { InputGuardDecision } from "@megrez/core";

import type { PersonaStateStore } from "./store.js";
import type {
  HarassmentEscalationConfig,
  HarassmentOutcome,
  HarassmentStage,
} from "./types.js";

interface RuntimeUserMemory {
  triggerTimestamps: number[];
  recentMessages: Array<{ ts: number; text: string }>;
}

const MAX_RECENT_MESSAGES = 5;
const RECENT_MESSAGE_TTL_MS = 15 * 60 * 1000;

/**
 * Maps current bot energy (0..100) to harassment gain and decay multipliers:
 * - High energy (>= 65): higher patience (`0.8x` gain, `1.25x` decay)
 * - Normal energy (35..64): baseline (`1.0x` / `1.0x`)
 * - Tired (15..34): shorter fuse (`1.35x` gain, `0.7x` decay)
 * - Exhausted (< 15): fragile patience (`1.65x` gain, `0.5x` decay)
 */
export function getEnergyCoupling(energy: number): {
  gainMultiplier: number;
  decayMultiplier: number;
} {
  if (energy >= 65) return { gainMultiplier: 0.8, decayMultiplier: 1.25 };
  if (energy >= 35) return { gainMultiplier: 1.0, decayMultiplier: 1.0 };
  if (energy >= 15) return { gainMultiplier: 1.35, decayMultiplier: 0.7 };
  return { gainMultiplier: 1.65, decayMultiplier: 0.5 };
}

/**
 * Per-(botId, roomId, userId) harassment escalation state machine backed by SQLite
 * and coupled with the bot's live energy curve:
 *   Stage 0: normal
 *   Stage 1: mild annoyance -> brief, sharp modern-oral pushback
 *   Stage 2: patience exhausted -> single icy modern-oral ultimatum (no archaic phrasing)
 *   Stage 3: complete silence (hard drop before LLM & ack, 0 tokens) until cooldown decays
 *
 * Same-day cooldown expiry retains residual annoyance (`cooldownResidual`, default 1.0);
 * crossing the 00:30–06:30 sleep window wipes prior annoyance cleanly.
 */
export class HarassmentTracker {
  private readonly mem = new Map<string, RuntimeUserMemory>();
  private readonly decayIntervalMs: number;
  private readonly muteDurationMs: number;
  private readonly s1: number;
  private readonly s2: number;
  private readonly s3: number;
  private readonly cooldownResidual: number;
  private readonly goodwillRelief: number;
  readonly enabled: boolean;

  constructor(
    private readonly store: PersonaStateStore,
    cfg: HarassmentEscalationConfig = {},
  ) {
    this.enabled = cfg.enabled !== false;
    this.decayIntervalMs = Math.max(30, cfg.decayIntervalSec ?? 300) * 1000;
    this.muteDurationMs = Math.max(60, cfg.muteDurationSec ?? 1200) * 1000;
    this.s1 = cfg.stage1Threshold ?? 1.0;
    this.s2 = cfg.stage2Threshold ?? 2.5;
    this.s3 = cfg.stage3Threshold ?? 4.0;
    this.cooldownResidual = Math.max(0, Math.min(this.s2 - 0.1, cfg.cooldownResidual ?? 1.0));
    this.goodwillRelief = Math.max(0, cfg.goodwillRelief ?? 0.35);
  }

  private memKey(botId: string, roomId: string, userId: string): string {
    return `${botId}:${roomId}:${userId}`;
  }

  private getMem(botId: string, roomId: string, userId: string, now: number): RuntimeUserMemory {
    const key = this.memKey(botId, roomId, userId);
    let m = this.mem.get(key);
    if (!m) {
      m = { triggerTimestamps: [], recentMessages: [] };
      this.mem.set(key, m);
    }
    const threeMinAgo = now - 3 * 60 * 1000;
    m.triggerTimestamps = m.triggerTimestamps.filter((t) => t >= threeMinAgo);
    const msgCutoff = now - RECENT_MESSAGE_TTL_MS;
    m.recentMessages = m.recentMessages.filter((x) => x.ts >= msgCutoff);
    return m;
  }

  private getDecayedScore(
    botId: string,
    roomId: string,
    userId: string,
    now: number,
    opts: { energy?: number; lastWakeTs?: number } = {},
  ): { annoyance: number; mutedUntil: number; warned: boolean } {
    const stored = this.store.getUserHarassment(botId, roomId, userId);
    if (!stored) return { annoyance: 0, mutedUntil: 0, warned: false };

    const lastWakeTs = opts.lastWakeTs ?? 0;
    if (lastWakeTs > 0 && stored.updatedAt < lastWakeTs) {
      // Slept through 00:30–06:30: clear prior day's annoyance & mute records
      if (stored.annoyance > 0 || stored.mutedUntil > 0 || stored.warned) {
        this.store.saveUserHarassment({
          botId,
          roomId,
          userId,
          annoyance: 0,
          mutedUntil: 0,
          warned: false,
          updatedAt: now,
        });
      }
      return { annoyance: 0, mutedUntil: 0, warned: false };
    }

    if (stored.mutedUntil > now) {
      return {
        annoyance: stored.annoyance,
        mutedUntil: stored.mutedUntil,
        warned: stored.warned,
      };
    }

    // Same-day cooldown expiry: retain residual annoyance instead of instant amnesia
    if (stored.mutedUntil > 0 && stored.mutedUntil <= now) {
      this.store.saveUserHarassment({
        botId,
        roomId,
        userId,
        annoyance: this.cooldownResidual,
        mutedUntil: 0,
        warned: false,
        updatedAt: now,
      });
      return { annoyance: this.cooldownResidual, mutedUntil: 0, warned: false };
    }

    const { decayMultiplier } = getEnergyCoupling(opts.energy ?? 60);
    const elapsed = Math.max(0, now - stored.updatedAt);
    const decayed =
      elapsed > 0 && stored.annoyance > 0
        ? Math.max(
            0,
            Number(
              (stored.annoyance - (elapsed / this.decayIntervalMs) * decayMultiplier).toFixed(3),
            ),
          )
        : stored.annoyance;
    const warned = stored.warned && decayed >= this.s1;
    return { annoyance: decayed, mutedUntil: 0, warned };
  }

  getEffectiveAnnoyance(
    botId: string,
    roomId: string,
    userId: string,
    now = Date.now(),
    opts: { energy?: number; lastWakeTs?: number } = {},
  ): { annoyance: number; mutedUntil: number; warned: boolean } {
    if (!this.enabled || !userId) return { annoyance: 0, mutedUntil: 0, warned: false };
    return this.getDecayedScore(botId, roomId, userId, now, opts);
  }

  clearAllForBot(botId: string): void {
    const prefix = `${botId}:`;
    for (const k of this.mem.keys()) {
      if (k.startsWith(prefix)) this.mem.delete(k);
    }
  }

  isMuted(
    botId: string,
    roomId: string,
    userId: string,
    now = Date.now(),
    lastWakeTs = 0,
  ): { muted: boolean; remainingSec: number } {
    if (!this.enabled || !userId) return { muted: false, remainingSec: 0 };
    const { mutedUntil } = this.getDecayedScore(botId, roomId, userId, now, { lastWakeTs });
    if (mutedUntil > now) {
      return { muted: true, remainingSec: Math.ceil((mutedUntil - now) / 1000) };
    }
    return { muted: false, remainingSec: 0 };
  }

  getRecentMessages(
    botId: string,
    roomId: string,
    userId: string,
    now = Date.now(),
  ): string[] {
    if (!userId) return [];
    return this.getMem(botId, roomId, userId, now).recentMessages.map((x) => x.text);
  }

  record(
    botId: string,
    roomId: string,
    userId: string,
    text: string,
    verdict?: InputGuardDecision,
    now = Date.now(),
    opts: { energy?: number; lastWakeTs?: number } = {},
  ): HarassmentOutcome {
    const { gainMultiplier, decayMultiplier } = getEnergyCoupling(opts.energy ?? 60);
    if (!this.enabled || !userId) {
      return {
        stage: 0,
        annoyance: 0,
        delta: 0,
        gainMultiplier,
        muted: false,
        muteRemainingSec: 0,
      };
    }

    const m = this.getMem(botId, roomId, userId, now);
    m.triggerTimestamps.push(now);
    const clean = text.trim();
    if (clean) {
      m.recentMessages.push({ ts: now, text: clean.slice(0, 180) });
      while (m.recentMessages.length > MAX_RECENT_MESSAGES) {
        m.recentMessages.shift();
      }
    }

    let { annoyance, mutedUntil, warned: prevWarned } = this.getDecayedScore(
      botId,
      roomId,
      userId,
      now,
      opts,
    );

    let rawDelta = 0;
    const intent = verdict?.intent;
    const score = verdict?.harassmentScore ?? 0;
    const repProb = verdict?.repetitiveProb ?? 0;
    const isFriendlyIntent =
      (intent === "legitimate" || intent === "casual_chat") &&
      verdict?.allowed !== false;

    if (intent === "malicious_abuse" || score >= 2.3) {
      rawDelta += 2.5;
    } else if (isFriendlyIntent) {
      // Respect legitimate Q&A and friendly casual banter: only escalate when severity is clearly high.
      if (score >= 1.8) {
        rawDelta += Math.max(1.2, Math.min(2.2, score));
      }
    } else if (intent === "teasing_spam") {
      if (score >= 1.2 || repProb >= 0.6 || verdict?.allowed === false) {
        rawDelta += Math.max(1.1, Math.min(2.2, score || 1.3));
      } else {
        // Mild borderline tease: takes repeated pestering rather than snapping on turn 1
        rawDelta += 0.7;
      }
    } else if (score >= 1.45 || (verdict && !verdict.allowed)) {
      rawDelta += Math.max(1.1, Math.min(2.2, score || 1.3));
    }

    if (repProb >= 0.72) {
      rawDelta += 1.0;
    }

    const oneMinAgo = now - 60 * 1000;
    const count1m = m.triggerTimestamps.filter((t) => t >= oneMinAgo).length;
    // Only apply rapid-fire frequency escalation when the turn already shows teasing/spam/repetition
    // (or extreme flooding >= 6 msgs/min), so polite multi-turn Q&A or banter never triggers a false mute.
    const isSuspicious =
      rawDelta > 0 ||
      repProb >= 0.5 ||
      (!isFriendlyIntent && score >= 0.8) ||
      score >= 1.4;
    if ((isSuspicious && (count1m >= 3 || m.triggerTimestamps.length >= 5)) || count1m >= 6) {
      rawDelta += 1.0;
    }

    let delta = 0;
    let relieved = false;
    if (rawDelta > 0) {
      delta = Number((rawDelta * gainMultiplier).toFixed(2));
      annoyance = Number(Math.min(6, annoyance + delta).toFixed(2));
    } else if (
      annoyance > 0 &&
      annoyance < this.s2 &&
      isFriendlyIntent &&
      score < 0.4 &&
      repProb < 0.4
    ) {
      // Sincere normal conversation / apology gently cools mild annoyance faster
      annoyance = Math.max(
        0,
        Number((annoyance - this.goodwillRelief * decayMultiplier).toFixed(2)),
      );
      relieved = true;
    }

    let stage: HarassmentStage = 0;
    let nextWarned = false;
    if (annoyance >= this.s3) {
      stage = 3;
      mutedUntil = now + this.muteDurationMs;
    } else if (annoyance >= this.s2) {
      if (prevWarned && delta > 0) {
        // Ultimatum was already issued once; repeating provocation triggers immediate silence
        stage = 3;
        annoyance = Math.max(annoyance, this.s3);
        mutedUntil = now + this.muteDurationMs;
      } else {
        stage = 2;
        nextWarned = true;
      }
    } else if (annoyance >= this.s1) {
      stage = 1;
    }

    const prevStored = this.store.getUserHarassment(botId, roomId, userId);
    if (
      delta > 0 ||
      relieved ||
      mutedUntil > 0 ||
      (prevStored && prevStored.annoyance > 0 && annoyance <= 0.05) ||
      (prevStored && prevStored.warned !== nextWarned)
    ) {
      this.store.saveUserHarassment({
        botId,
        roomId,
        userId,
        annoyance: annoyance <= 0.05 ? 0 : annoyance,
        mutedUntil,
        warned: nextWarned,
        updatedAt: now,
      });
    }

    const moodNotice =
      stage === 1
        ? "对方正在拿无聊的话逗你或频繁戳你。保持良好教养与体面外壳，不骂人也不端古风腔，用一句冷静带锐度的现代口语吐槽把对方戳破（15～30 字，类似「这算盘打得隔着屏幕我都听见了」「话倒是说得漂亮」的质感），绝不陪演。"
        : stage === 2
          ? "对方无视分寸反复缠着骚扰你，耐心已经见底。保持体面但语气彻底降到冰点，禁止古风词（别说「恕不奉陪」「失礼了」），只发极简一句冷淡现代口语最后通牒（10～20 字，如「差不多行了，真当我很闲么」「这话我就说到这，自己忙吧」），绝不辩论。"
          : undefined;

    return {
      stage,
      annoyance,
      delta,
      gainMultiplier,
      muted: stage === 3,
      muteRemainingSec: stage === 3 ? Math.ceil(this.muteDurationMs / 1000) : 0,
      moodNotice,
    };
  }
}
