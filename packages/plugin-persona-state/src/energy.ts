import {
  getSleepCycleInfo,
  SLEEP_START_MIN,
  SLEEP_WAKE_MIN,
} from "./circadian.js";
import type { PersonaStateStore } from "./store.js";
import type { EnergyConfig, EnergySnapshot } from "./types.js";

/**
 * 24-hour circadian baseline curve anchors (in waking minute space: 06:30=390 .. 24:30=1470).
 * Outside [390, 1470), i.e. 00:30..06:30, the bot is `sleeping` (baseline = 0).
 */
const WAKING_CURVE_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [390, 5],   // 06:30 刚醒很累
  [450, 15],  // 07:30 缓慢恢复但依然很累
  [540, 25],  // 09:00 刚上班很累
  [600, 38],  // 10:00 开始提神开机
  [630, 76],  // 10:30 上午还算很精神
  [690, 80],  // 11:30 上午峰值
  [720, 62],  // 12:00 临近午饭回落
  [735, 26],  // 12:15 午困袭来、很累想午睡
  [780, 22],  // 13:00 午休低谷
  [810, 35],  // 13:30 开始清醒
  [840, 86],  // 14:00 下午进入主力工作状态
  [960, 90],  // 16:00 全天最高精力
  [1020, 82], // 17:00 接近收尾
  [1050, 60], // 17:30 临下班有点疲劳
  [1080, 46], // 18:00 正常下班，精力下降
  [1110, 28], // 18:30 下班后很累
  [1170, 26], // 19:30 下班低谷
  [1200, 40], // 20:00 晚饭歇完开始回缓
  [1245, 62], // 20:45 晚间还行
  [1350, 60], // 22:30 晚间平稳
  [1380, 54], // 23:00 开始快速下滑
  [1410, 36], // 23:30 下降很快
  [1440, 20], // 00:00 很累
  [1470, 0],  // 00:30 睁不动眼，进入 sleeping
];

/** Smooth cosine interpolation along the 24h worker circadian baseline curve. */
export function evaluateEnergyBaseline(totalMin: number): {
  baseline: number;
  isSleeping: boolean;
} {
  if (totalMin >= SLEEP_START_MIN && totalMin < SLEEP_WAKE_MIN) {
    return { baseline: 0, isSleeping: true };
  }
  // Map 00:00..00:29 into 1440..1469 so waking time forms a continuous [390, 1470) range
  const t = totalMin < SLEEP_START_MIN ? totalMin + 1440 : totalMin;
  for (let i = 0; i < WAKING_CURVE_ANCHORS.length - 1; i++) {
    const a0 = WAKING_CURVE_ANCHORS[i];
    const a1 = WAKING_CURVE_ANCHORS[i + 1];
    if (!a0 || !a1) continue;
    const [t0, e0] = a0;
    const [t1, e1] = a1;
    if (t >= t0 && t <= t1) {
      const u = t1 === t0 ? 0 : (t - t0) / (t1 - t0);
      const smooth = (1 - Math.cos(Math.PI * u)) / 2;
      return {
        baseline: Number((e0 + (e1 - e0) * smooth).toFixed(1)),
        isSleeping: false,
      };
    }
  }
  return { baseline: 0, isSleeping: true };
}

/**
 * Per-Bot 24h circadian energy curve + short-term chat fatigue debt backed by SQLite.
 *
 * `energy = clamp(baseline(t) - debt, 0, 100)`, while `00:30–06:30` enters `sleeping`
 * (energy = 0, short-term fatigue debt clears overnight).
 */
export class EnergyTracker {
  readonly enabled: boolean;
  private readonly timezone?: string;
  private readonly debtDecayPerMin: number;
  private readonly maxDebt: number;
  private readonly baseTurnDebt: number;
  private readonly longReplyDebt: number;
  private readonly harassmentDebt: number;

  constructor(
    private readonly store: PersonaStateStore,
    cfg: EnergyConfig = {},
    timezone?: string,
  ) {
    for (const key of [
      "dayRecoveryPerMin",
      "nightRecoveryPerMin",
      "normalCost",
      "lateNightExtraCost",
      "harassmentExtraCost",
    ]) {
      if (Object.prototype.hasOwnProperty.call(cfg, key)) {
        throw new Error(
          `Energy config "${key}" has been removed and is rejected; use debtDecayPerMin, maxDebt, baseTurnDebt, longReplyDebt, harassmentDebt.`,
        );
      }
    }
    this.enabled = cfg.enabled !== false;
    this.timezone = timezone;
    this.debtDecayPerMin = Math.max(0.1, cfg.debtDecayPerMin ?? 0.8);
    this.maxDebt = Math.max(5, cfg.maxDebt ?? 35);
    this.baseTurnDebt = Math.max(0, cfg.baseTurnDebt ?? 2.5);
    this.longReplyDebt = Math.max(0, cfg.longReplyDebt ?? 1.5);
    this.harassmentDebt = Math.max(0, cfg.harassmentDebt ?? 3.0);
  }

  private resolveDecayedDebt(botId: string, nowDate: Date, lastWakeTs: number, isSleeping: boolean): number {
    if (isSleeping) return 0;
    const stored = this.store.getBotEnergy(botId);
    if (!stored || stored.updatedAt < lastWakeTs) return 0;
    const rawDebt = Math.max(0, stored.debt ?? 0);
    if (rawDebt <= 0) return 0;
    const elapsedMin = Math.max(0, (nowDate.getTime() - stored.updatedAt) / 60_000);
    return Math.max(0, Number((rawDebt - elapsedMin * this.debtDecayPerMin).toFixed(2)));
  }

  peek(botId: string, nowDate = new Date()): EnergySnapshot {
    const { isSleeping, lastWakeTs, totalMin } = getSleepCycleInfo(nowDate, this.timezone);
    if (!this.enabled) {
      return {
        energy: 100,
        baseline: 100,
        debt: 0,
        isSleeping: false,
        fatigueLabel: "fresh",
      };
    }
    const { baseline } = evaluateEnergyBaseline(totalMin);
    const debt = this.resolveDecayedDebt(botId, nowDate, lastWakeTs, isSleeping);
    const rawEnergy = isSleeping ? 0 : Math.max(0, Math.min(100, baseline - debt));
    return this.toSnapshot(rawEnergy, baseline, debt, isSleeping);
  }

  consume(
    botId: string,
    opts: {
      isHarassment?: boolean;
      harshWeatherCost?: number;
      replyLength?: number;
    },
    nowDate = new Date(),
  ): EnergySnapshot {
    if (!this.enabled) {
      return {
        energy: 100,
        baseline: 100,
        debt: 0,
        isSleeping: false,
        fatigueLabel: "fresh",
      };
    }
    const nowMs = nowDate.getTime();
    const { isSleeping, lastWakeTs, totalMin } = getSleepCycleInfo(nowDate, this.timezone);
    const { baseline } = evaluateEnergyBaseline(totalMin);

    if (isSleeping) {
      this.store.saveBotEnergy({ botId, energy: 0, debt: 0, updatedAt: nowMs });
      return this.toSnapshot(0, 0, 0, true);
    }

    const currentDebt = this.resolveDecayedDebt(botId, nowDate, lastWakeTs, false);
    let added = this.baseTurnDebt;
    if (opts.isHarassment) added += this.harassmentDebt;
    if ((opts.replyLength ?? 0) > 240) added += this.longReplyDebt;
    if (opts.harshWeatherCost && opts.harshWeatherCost > 0) {
      added += opts.harshWeatherCost;
    }

    const nextDebt = Number(Math.min(this.maxDebt, currentDebt + added).toFixed(1));
    const nextEnergy = Number(Math.max(0, Math.min(100, baseline - nextDebt)).toFixed(1));
    this.store.saveBotEnergy({ botId, energy: nextEnergy, debt: nextDebt, updatedAt: nowMs });
    return this.toSnapshot(nextEnergy, baseline, nextDebt, false);
  }

  /** Role-aware implicit RP hint for `<persona_state>` (never overly cutesy/clingy). */
  formatHint(
    snap: EnergySnapshot,
    opts: { isOwner: boolean; isDirect: boolean },
  ): string | undefined {
    if (!this.enabled) return undefined;
    if (snap.isSleeping) {
      if (opts.isOwner) {
        return opts.isDirect
          ? "凌晨睡眠时间被主管叫醒了，带着睁不开眼的迷糊困意和一句克制的小声嘟囔（别发嗲也别过度撒娇），话极简但还是乖乖把正事应下。"
          : "凌晨睡眠时间在群里被主管点名叫醒了，略显困倦、极简几句带过（群里更收着一点，别发嗲），把主管的事妥善应下。";
      }
      return undefined;
    }

    if (snap.fatigueLabel === "exhausted") {
      return opts.isOwner
        ? "精力快见底、困得快睁不开眼了。跟主管说话极简，带一点克制的真实疲惫与小声念叨（不发嗲），但事照样办好。"
        : "精力快见底、困得快睁不开眼了。极度惜字，只回最核心的一两句，保持礼貌体面但绝不多废话。";
    }
    if (snap.fatigueLabel === "tired") {
      return opts.isOwner
        ? "当前处于疲惫/犯困时段，精力偏低。回主管时语气温和带一点真实的累感（略微嘴硬心软地轻叹一句，别过度撒娇），句子简短、正事照样办妥。"
        : "当前处于工作疲惫/犯困时段，精力偏低。说话比平时更精炼、省去客套，带一点淡淡的打工人倦意，但礼貌体面、正事照样办干净。";
    }
    if (snap.fatigueLabel === "mild") {
      return "精力中等平稳，正常现代口语节奏，简练直接、不啰嗦。";
    }
    return "当前精力充沛、头脑清醒，回答利落高效，善意玩笑也能从容接梗。";
  }

  private toSnapshot(
    rawEnergy: number,
    rawBaseline: number,
    rawDebt: number,
    isSleeping: boolean,
  ): EnergySnapshot {
    const energy = isSleeping ? 0 : Math.round(Math.max(0, Math.min(100, rawEnergy)));
    const baseline = Math.round(Math.max(0, Math.min(100, rawBaseline)));
    const debt = Number(Math.max(0, rawDebt).toFixed(1));

    if (isSleeping) {
      return {
        energy: 0,
        baseline: 0,
        debt: 0,
        isSleeping: true,
        fatigueLabel: "sleeping",
      };
    }
    if (energy < 15) {
      return {
        energy,
        baseline,
        debt,
        isSleeping: false,
        fatigueLabel: "exhausted",
        hint: "精力快见底了，极度惜字，只回最核心的一两句。",
      };
    }
    if (energy < 38) {
      return {
        energy,
        baseline,
        debt,
        isSleeping: false,
        fatigueLabel: "tired",
        hint: "现在比较累/犯困，语气带一丝真实的打工人倦意、句子更短，但正事照样办干净。",
      };
    }
    if (energy < 65) {
      return {
        energy,
        baseline,
        debt,
        isSleeping: false,
        fatigueLabel: "mild",
        hint: "精力平稳偏中等，说话简练利落。",
      };
    }
    return {
      energy,
      baseline,
      debt,
      isSleeping: false,
      fatigueLabel: "fresh",
    };
  }
}
