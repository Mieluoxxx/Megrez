import type {
  CircadianConfig,
  CircadianPhaseId,
  CircadianSnapshot,
} from "./types.js";

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** Sleep window in local minutes of day: 00:30 (30) to 06:30 (390) */
export const SLEEP_START_MIN = 30;
export const SLEEP_WAKE_MIN = 390;

const clockFmtCache = new Map<string, Intl.DateTimeFormat>();
const circadianMemo = new Map<string, { minuteBucket: number; snap: CircadianSnapshot }>();

function getClockFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = clockFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hour12: false,
    });
    clockFmtCache.set(tz, fmt);
  }
  return fmt;
}

export function getLocalClockParts(
  now: Date,
  timezone?: string,
): { hour: number; minute: number; second: number; weekdayIndex: number; timezone: string } {
  const tz = timezone?.trim() || "Asia/Shanghai";
  try {
    const fmt = getClockFormatter(tz);
    const parts = fmt.formatToParts(now);
    const hour = Number.parseInt(
      parts.find((p) => p.type === "hour")?.value ?? "0",
      10,
    ) % 24;
    const minute = Number.parseInt(
      parts.find((p) => p.type === "minute")?.value ?? "0",
      10,
    );
    const second = Number.parseInt(
      parts.find((p) => p.type === "second")?.value ?? "0",
      10,
    ) % 60;
    const wdStr = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
    const wdMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    return { hour, minute, second, weekdayIndex: wdMap[wdStr] ?? now.getDay(), timezone: tz };
  } catch {
    return {
      hour: now.getHours(),
      minute: now.getMinutes(),
      second: now.getSeconds(),
      weekdayIndex: now.getDay(),
      timezone: tz,
    };
  }
}

/**
 * Returns sleep status and the timestamp of the most recent 06:30 local wakeup
 * boundary (`lastWakeTs <= now`). Any state recorded before `lastWakeTs` has
 * crossed the 00:30–06:30 sleep window.
 */
export function getSleepCycleInfo(
  now = new Date(),
  timezone?: string,
): { isSleeping: boolean; lastWakeTs: number; totalMin: number } {
  const { hour, minute, second } = getLocalClockParts(now, timezone);
  const totalMin = hour * 60 + minute;
  const isSleeping = totalMin >= SLEEP_START_MIN && totalMin < SLEEP_WAKE_MIN;
  const minsSinceWake =
    totalMin >= SLEEP_WAKE_MIN
      ? totalMin - SLEEP_WAKE_MIN
      : 1440 - SLEEP_WAKE_MIN + totalMin;
  const lastWakeTs = now.getTime() - minsSinceWake * 60_000 - second * 1000;
  return { isSleeping, lastWakeTs, totalMin };
}

/**
 * Evaluates real-world local time into a unified 24h worker circadian rhythm
 * (consistent across workdays and holidays, aligned with the 24h energy curve).
 */
export function evaluateCircadian(
  cfg: CircadianConfig = {},
  now = new Date(),
  _opts: { isRestDay?: boolean } = {},
): CircadianSnapshot {
  const tz = cfg.timezone?.trim() || "Asia/Shanghai";
  const minuteBucket = Math.floor(now.getTime() / 60_000);
  const hit = circadianMemo.get(tz);
  if (hit && hit.minuteBucket === minuteBucket) {
    return hit.snap;
  }

  const { hour, minute, weekdayIndex } = getLocalClockParts(now, tz);
  const totalMin = hour * 60 + minute;
  const pad = (n: number) => String(n).padStart(2, "0");
  const timeLabel = `${pad(hour)}:${pad(minute)}`;
  const weekdayLabel = WEEKDAYS_ZH[weekdayIndex] ?? "工作日";
  const isWeekend = weekdayIndex === 0 || weekdayIndex === 6;

  let phase: CircadianPhaseId;
  let hint: string;
  let isLateNight = false;
  let isSleeping = false;

  if (totalMin >= SLEEP_START_MIN && totalMin < SLEEP_WAKE_MIN) {
    // 00:30 - 06:30
    phase = "sleeping";
    isLateNight = true;
    isSleeping = true;
    hint = "现在是凌晨休息睡眠时段（00:30–06:30），你刚睡着或睡得很沉，睁不开眼、意识迷糊，只想快点睡回去。";
  } else if (totalMin >= 390 && totalMin < 540) {
    // 06:30 - 09:00
    phase = "early_morning";
    hint = "现在是清晨刚醒到出门前时段（06:30–09:00），刚起床还很困、精力刚开始慢慢回升，说话简短带点早起倦意。";
  } else if (totalMin >= 540 && totalMin < 600) {
    // 09:00 - 10:00
    phase = "morning_startup";
    hint = "现在是刚上班开机时段（09:00–10:00），人还很累没完全缓过来，回复直奔重点、尽量少说废话。";
  } else if (totalMin >= 600 && totalMin < 720) {
    // 10:00 - 12:00
    phase = "morning_focus";
    hint = "现在是上午工作时段（10:00–12:00），精神还算不错、思路清晰，回答干脆利落。";
  } else if (totalMin >= 720 && totalMin < 810) {
    // 12:00 - 13:30
    phase = "noon_nap";
    hint = "现在是午饭与午休时段（12:00–13:30），人很困很想午睡（要到 13:30 才真正清醒），说话略慢、字数偏少。";
  } else if (totalMin >= 810 && totalMin < 1020) {
    // 13:30 - 17:00
    phase = "afternoon_focus";
    hint = "现在是下午主力工作时段（13:30–17:00），午休醒来精神饱满、很能干活，办事稳健高效。";
  } else if (totalMin >= 1020 && totalMin < 1080) {
    // 17:00 - 18:00
    phase = "late_afternoon";
    hint = "现在是临近下班时段（17:00–18:00），忙了一天有点疲劳，语气平静精炼。";
  } else if (totalMin >= 1080 && totalMin < 1200) {
    // 18:00 - 20:00
    phase = "evening_tired";
    hint = "现在是刚下班/晚饭时段（18:00–20:00），刚离开工位被掏空、感觉很累，只想简单几句把事说完。";
  } else if (totalMin >= 1200 && totalMin < 1380) {
    // 20:00 - 23:00
    phase = "evening_relax";
    hint = "现在是晚间休息时段（20:00–23:00），吃完歇过劲了状态还行，节奏平稳自然。";
  } else {
    // 23:00 - 00:30
    phase = "late_night_drop";
    isLateNight = true;
    hint = "现在是深夜临睡滑坡时段（23:00–00:30），精力掉得很快、越来越困，说话越发简短惜字。";
  }

  const snap: CircadianSnapshot = {
    phase,
    timeLabel,
    weekdayLabel,
    timezone: tz,
    totalMin,
    isWeekend,
    isLateNight,
    isSleeping,
    hint,
  };
  circadianMemo.set(tz, { minuteBucket, snap });
  return snap;
}
