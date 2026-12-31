import { Solar } from "lunar-typescript";

import type {
  CalendarConfig,
  CalendarSnapshot,
  CalendarStateId,
} from "./types.js";

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface LocalDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number;
  weekdayIndex: number; // 0=Sun..6=Sat
}

interface LunarDateParts {
  month: number; // 1..12
  day: number; // 1..30
  isLeap: boolean;
  dayName: string;
  jieQi: string;
  label: string;
}

const gregorianFmtCache = new Map<string, Intl.DateTimeFormat>();
const calendarMemo = new Map<string, { hourBucket: number; snap: CalendarSnapshot }>();

function getGregorianFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = gregorianFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      weekday: "short",
      hour12: false,
    });
    gregorianFmtCache.set(tz, fmt);
  }
  return fmt;
}

function getLocalDateParts(now: Date, timezone?: string): LocalDateParts {
  const tz = timezone?.trim() || "Asia/Shanghai";
  try {
    const fmt = getGregorianFormatter(tz);
    const parts = fmt.formatToParts(now);
    const num = (type: string, fallback: number) =>
      Number.parseInt(parts.find((p) => p.type === type)?.value ?? String(fallback), 10);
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
    return {
      year: num("year", now.getFullYear()),
      month: num("month", now.getMonth() + 1),
      day: num("day", now.getDate()),
      hour: num("hour", now.getHours()) % 24,
      weekdayIndex: wdMap[wdStr] ?? now.getDay(),
    };
  } catch {
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      hour: now.getHours(),
      weekdayIndex: now.getDay(),
    };
  }
}

function getLunarDateParts(local: LocalDateParts): LunarDateParts {
  try {
    const lunar = Solar.fromYmd(local.year, local.month, local.day).getLunar();
    const rawMonth = lunar.getMonth();
    const isLeap = rawMonth < 0;
    const month = Math.abs(rawMonth);
    const day = lunar.getDay();
    const dayName = lunar.getDayInChinese();
    const label = `${isLeap ? "闰" : ""}${lunar.getMonthInChinese()}月${dayName}`;
    return {
      month,
      day,
      isLeap,
      dayName,
      jieQi: lunar.getJieQi() || "",
      label,
    };
  } catch {
    return { month: 1, day: 1, isLeap: false, dayName: "初一", jieQi: "", label: "" };
  }
}

interface HolidayMatch {
  name: string;
  state: CalendarStateId;
  isRestDay: boolean;
  hint: string;
}

function detectHolidayForDate(
  local: LocalDateParts,
  lunar: LunarDateParts,
  tomorrowLunar: LunarDateParts,
  customDates?: Record<string, string>,
): HolidayMatch | null {
  const pad = (n: number) => String(n).padStart(2, "0");
  const mmdd = `${pad(local.month)}-${pad(local.day)}`;
  const yyyymmdd = `${local.year}-${mmdd}`;

  // 0. User custom dates (highest priority)
  const customName = customDates?.[yyyymmdd] || customDates?.[mmdd];
  if (customName?.trim()) {
    return {
      name: customName.trim(),
      state: "holiday",
      isRestDay: false,
      hint: `今天是特别日子「${customName.trim()}」，聊到相关话题时自然回应，不必刻意生硬提醒。`,
    };
  }

  // 1. Traditional Chinese Lunar Festivals (non-leap months)
  if (!tomorrowLunar.isLeap && tomorrowLunar.month === 1 && tomorrowLunar.day === 1) {
    return {
      name: "除夕",
      state: "eve",
      isRestDay: true,
      hint: "今天是除夕守岁夜，气氛难得温和一点，顺嘴可祝句过年好或问吃年夜饭没（别过度煽情）。",
    };
  }
  if (!lunar.isLeap) {
    if (lunar.month === 1 && lunar.day === 1) {
      return {
        name: "春节",
        state: "holiday",
        isRestDay: true,
        hint: "今天是大年初一春节，节奏松弛，顺嘴可回一句新年好，保持体面自然。",
      };
    }
    if (lunar.month === 1 && lunar.day >= 2 && lunar.day <= 7) {
      return {
        name: `春节假期（正月${lunar.dayName}）`,
        state: "holiday_period",
        isRestDay: true,
        hint: "正值春节假期期间，整体节奏偏轻松，不催人加班干活。",
      };
    }
    if (lunar.month === 1 && lunar.day === 15) {
      return {
        name: "元宵节",
        state: "holiday",
        isRestDay: false,
        hint: "今天是元宵节（正月十五），聊到晚饭/宵夜时可顺嘴提一句汤圆/元宵。",
      };
    }
    if (lunar.month === 5 && lunar.day === 5) {
      return {
        name: "端午节",
        state: "holiday",
        isRestDay: true,
        hint: "今天是端午节假期，节奏略松弛，聊到吃的时可自然提一嘴粽子。",
      };
    }
    if (lunar.month === 7 && lunar.day === 7) {
      return {
        name: "七夕",
        state: "holiday",
        isRestDay: false,
        hint: "今天是七夕，保持体面克制，绝不油腻，对群友调侃可冷静回怼。",
      };
    }
    if (lunar.month === 8 && lunar.day === 15) {
      return {
        name: "中秋节",
        state: "holiday",
        isRestDay: true,
        hint: "今天是中秋节，气氛安静温和，聊到晚上/月亮/茶点时可顺嘴带过月饼或赏月。",
      };
    }
    if (lunar.month === 9 && lunar.day === 9) {
      return {
        name: "重阳节",
        state: "holiday",
        isRestDay: false,
        hint: "今天是重阳节，秋意渐浓，顺嘴可自然带过天气转凉。",
      };
    }
    if (lunar.month === 12 && lunar.day === 8) {
      return {
        name: "腊八节",
        state: "holiday",
        isRestDay: false,
        hint: "今天是腊八节，年底将近，天冷时可顺嘴提一句喝点热的。",
      };
    }
    if (lunar.month === 12 && lunar.day === 24) {
      return {
        name: "南方小年",
        state: "holiday",
        isRestDay: false,
        hint: "今天是南方小年（腊月廿四），年味渐近，保持自然口语即可。",
      };
    }
  }

  // 2. Solar terms (Qingming & Winter Solstice via lunar-typescript)
  if (lunar.jieQi === "清明") {
    return {
      name: "清明节",
      state: "holiday",
      isRestDay: true,
      hint: "今天是清明节假期，语气保持平稳克制、略带安静感。",
    };
  }
  if (lunar.jieQi === "冬至") {
    return {
      name: "冬至",
      state: "holiday",
      isRestDay: false,
      hint: "今天是冬至，白昼最短天也冷，聊到吃饭/保暖时可顺嘴提一句吃点热乎的。",
    };
  }

  // 3. Major Gregorian holidays & eves
  if (mmdd === "01-01") {
    return {
      name: "元旦",
      state: "holiday",
      isRestDay: true,
      hint: "今天是元旦新年第一天，假期节奏松弛，顺嘴可道一声新年好。",
    };
  }
  if (mmdd === "02-14") {
    return {
      name: "情人节",
      state: "holiday",
      isRestDay: false,
      hint: "今天是情人节，保持体面克制，绝不主动起哄。",
    };
  }
  if (mmdd === "05-01") {
    return {
      name: "劳动节",
      state: "holiday",
      isRestDay: true,
      hint: "今天是五一劳动节假期，难得不用连轴转，语气略松弛。",
    };
  }
  if (local.month === 5 && local.day >= 2 && local.day <= 5) {
    return {
      name: "五一假期",
      state: "holiday_period",
      isRestDay: true,
      hint: "正值五一假期，整体节奏轻松些。",
    };
  }
  if (mmdd === "06-01") {
    return {
      name: "儿童节",
      state: "holiday",
      isRestDay: false,
      hint: "今天是儿童节，如果有人拿这个装嫩撒娇可以顺口淡淡吐槽一句。",
    };
  }
  if (mmdd === "10-01") {
    return {
      name: "国庆节",
      state: "holiday",
      isRestDay: true,
      hint: "今天是国庆长假第一天，节奏松弛，不用催着干活。",
    };
  }
  if (local.month === 10 && local.day >= 2 && local.day <= 7) {
    return {
      name: "国庆假期",
      state: "holiday_period",
      isRestDay: true,
      hint: "正值国庆长假期间，气氛轻松一点。",
    };
  }
  if (mmdd === "12-24") {
    return {
      name: "平安夜",
      state: "eve",
      isRestDay: false,
      hint: "今天是平安夜，冬夜气氛偏安静温和，不必刻意硬提。",
    };
  }
  if (mmdd === "12-25") {
    return {
      name: "圣诞节",
      state: "holiday",
      isRestDay: false,
      hint: "今天是圣诞节，聊到节日或冬天时可自然回应一句圣诞快乐。",
    };
  }
  if (mmdd === "12-31") {
    return {
      name: "跨年夜",
      state: "eve",
      isRestDay: false,
      hint: "今天是一年最后一天跨年夜，带一点岁末收尾的安静感。",
    };
  }

  return null;
}

/**
 * Evaluates Gregorian holidays, Chinese traditional lunar festivals, solar terms,
 * and workday/weekend/Friday-evening rhythm with zero external dependencies.
 */
export function evaluateCalendar(
  cfg: CalendarConfig = {},
  now = new Date(),
): CalendarSnapshot {
  const tz = cfg.timezone?.trim() || "Asia/Shanghai";
  // Calendar state only changes on hour boundary (17:00 Friday evening) or day boundary
  const hourBucket = Math.floor(now.getTime() / 3_600_000);
  const hasCustom = Boolean(cfg.customDates && Object.keys(cfg.customDates).length > 0);
  const memoKey = hasCustom ? `${tz}|${JSON.stringify(cfg.customDates)}` : tz;
  const hit = calendarMemo.get(memoKey);
  if (hit && hit.hourBucket === hourBucket) {
    return hit.snap;
  }

  const local = getLocalDateParts(now, tz);
  const lunar = getLunarDateParts(local);
  const tomorrowDate = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowLocal = getLocalDateParts(tomorrowDate, tz);
  const tomorrowLunar = getLunarDateParts(tomorrowLocal);
  const dayAfterLocal = getLocalDateParts(
    new Date(now.getTime() + 48 * 60 * 60 * 1000),
    tz,
  );
  const dayAfterLunar = getLunarDateParts(dayAfterLocal);

  const dateLabel = `${local.month}月${local.day}日`;
  const weekdayLabel = WEEKDAYS_ZH[local.weekdayIndex] ?? "工作日";
  const isWeekend = local.weekdayIndex === 0 || local.weekdayIndex === 6;

  let snap: CalendarSnapshot;

  // 1. Check today's holiday / festival / holiday week
  const todayHit = detectHolidayForDate(
    local,
    lunar,
    tomorrowLunar,
    cfg.customDates,
  );
  if (todayHit) {
    snap = {
      state: todayHit.state,
      dateLabel,
      weekdayLabel,
      lunarLabel: lunar.label,
      occasion: todayHit.name,
      isRestDay: todayHit.isRestDay || isWeekend,
      hint: todayHit.hint,
    };
  } else {
    // 2. Check if tomorrow is a major public holiday (Holiday Eve anticipation!)
    const tomorrowHit = detectHolidayForDate(
      tomorrowLocal,
      tomorrowLunar,
      dayAfterLunar,
      cfg.customDates,
    );
    if (tomorrowHit && tomorrowHit.state === "holiday" && tomorrowHit.isRestDay) {
      snap = {
        state: "eve",
        dateLabel,
        weekdayLabel,
        lunarLabel: lunar.label,
        occasion: `${tomorrowHit.name}前夜`,
        isRestDay: isWeekend,
        hint: `明天就是${tomorrowHit.name}假期，今天有点放假前夕的松弛感，但不必硬提日历。`,
      };
    } else if (local.weekdayIndex === 5 && local.hour >= 17) {
      // 3. Friday evening worker vibe
      snap = {
        state: "friday_evening",
        dateLabel,
        weekdayLabel,
        lunarLabel: lunar.label,
        occasion: "周五傍晚",
        isRestDay: false,
        hint: "周五傍晚快熬完一周了，语气里带一丝轻微的迎周末松弛感（不必刻意说破）。",
      };
    } else if (isWeekend) {
      // 4. Weekend vs regular workday
      snap = {
        state: "weekend",
        dateLabel,
        weekdayLabel,
        lunarLabel: lunar.label,
        isRestDay: true,
      };
    } else {
      snap = {
        state: "workday",
        dateLabel,
        weekdayLabel,
        lunarLabel: lunar.label,
        isRestDay: false,
      };
    }
  }

  calendarMemo.set(memoKey, { hourBucket, snap });
  return snap;
}
