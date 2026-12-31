import type { MegrezInputGuardConfig } from "@megrez/core";

export interface CircadianConfig {
  /** Enable real-world local clock & schedule awareness (default true) */
  enabled?: boolean;
  /** Optional IANA timezone override (defaults to host local timezone) */
  timezone?: string;
}

export interface EnergyConfig {
  /** Enable bot energy / fatigue tracking (default true) */
  enabled?: boolean;
  /** Short-term fatigue debt recovered per idle minute (default 0.8) */
  debtDecayPerMin?: number;
  /** Maximum short-term fatigue debt subtracted from circadian baseline (default 35) */
  maxDebt?: number;
  /** Base short-term fatigue debt added per completed reply (default 2.5) */
  baseTurnDebt?: number;
  /** Extra fatigue debt when bot reply length exceeds 240 chars (default 1.5) */
  longReplyDebt?: number;
  /** Extra fatigue debt when handling harassment (default 3.0) */
  harassmentDebt?: number;
  /** Legacy fields kept optional for config backwards-compatibility */
  dayRecoveryPerMin?: number;
  nightRecoveryPerMin?: number;
  normalCost?: number;
  lateNightExtraCost?: number;
  harassmentExtraCost?: number;
}

export interface HarassmentEscalationConfig {
  /** Enable gradual attitude escalation -> hard silence for non-owner harassment (default true) */
  enabled?: boolean;
  /** Seconds per 1.0 point of natural annoyance decay at normal energy (default 300 = 5 min) */
  decayIntervalSec?: number;
  /** Silence duration in seconds once Stage 3 is reached (default 1200 = 20 min) */
  muteDurationSec?: number;
  /** Threshold for Stage 1 mild annoyance / sharp pushback (default 1.0) */
  stage1Threshold?: number;
  /** Threshold for Stage 2 icy cold ultimatum (default 2.5) */
  stage2Threshold?: number;
  /** Threshold for Stage 3 hard silence (default 4.0) */
  stage3Threshold?: number;
  /** Residual annoyance kept after same-day mute expires (default 1.0; wiped on sleep) */
  cooldownResidual?: number;
  /** Annoyance relief when user sends clean legitimate message/apology (default 0.35) */
  goodwillRelief?: number;
}

export interface WakeupConfig {
  /** Enable semantic keyword + sticky follow-up wakeup via Gemini Decision 1 (default true) */
  enabled?: boolean;
  /** Explicit wake keywords for this bot (Chinese substring / ASCII word-boundary match). Auto-derived from bot name/aliases if omitted. */
  keywords?: string[];
  /** Decision 1 probability threshold for Owner keyword mentions (default 0.48) */
  ownerKeywordThreshold?: number;
  /** Decision 1 probability threshold for non-Owner keyword mentions (default 0.72) */
  memberKeywordThreshold?: number;
  /** Enable short-window sticky follow-up after the bot replies to a user (default true) */
  stickyEnabled?: boolean;
  /** Sticky follow-up window in seconds for Owner (default 60) */
  ownerStickyWindowSec?: number;
  /** Sticky follow-up window in seconds for non-Owner (default 45) */
  memberStickyWindowSec?: number;
  /** Max messages from other users before a sticky window expires early (default 3) */
  stickyMaxIntervening?: number;
  /** Decision 1 probability threshold for Owner sticky follow-ups (default 0.55) */
  ownerStickyThreshold?: number;
  /** Decision 1 probability threshold for non-Owner sticky follow-ups (default 0.78) */
  memberStickyThreshold?: number;
  /** Probability threshold for Owner quote-replying to the bot (default 0.50) */
  ownerQuoteThreshold?: number;
  /** Probability threshold for non-owner quote-replying to the bot (default 0.62) */
  memberQuoteThreshold?: number;
  /** Timeout in ms for Gemini Decision 1 wakeup call (default 4000) */
  timeoutMs?: number;
}

export interface WeatherConfig {
  /** Enable real-world weather state machine (default true) */
  enabled?: boolean;
  /** Default city name (e.g. "南京", "上海", "Tokyo") */
  location?: string;
  /** Optional explicit latitude override (skips geocoding if paired with longitude) */
  latitude?: number;
  /** Optional explicit longitude override */
  longitude?: number;
  /** Background refresh interval in minutes (default 30) */
  refreshIntervalMin?: number;
  /** How long a weather transition event (e.g. just_rained) stays active in minutes (default 45) */
  transitionTtlMin?: number;
  /** Extra energy cost per turn during harsh weather (storm/heavy_rain/snow/extreme cold or heat, default 1) */
  harshWeatherExtraCost?: number;
  /** HTTP timeout in ms for Open-Meteo requests (default 8000) */
  timeoutMs?: number;
}

export interface CalendarConfig {
  /** Enable holiday, traditional lunar festival & date rhythm state machine (default true) */
  enabled?: boolean;
  /** Optional IANA timezone override (default Asia/Shanghai or host local) */
  timezone?: string;
  /** Custom fixed annual dates e.g. `{ "02-14": "纪念日" }` or `{ "2026-12-20": "发版日" }` */
  customDates?: Record<string, string>;
}

export interface PersonaStatePluginConfig {
  /** Bot IDs or names this RP state engine applies to (e.g. ["saki"]). Empty/omitted applies to non-main bots. */
  bots?: string[];
  /** Custom SQLite database path (default ~/.megrez/persona-state.sqlite) */
  dbFile?: string;
  /** Semantic screening config (Gemini Decision 1 / Embedding 2 / Hybrid) */
  inputGuard?: MegrezInputGuardConfig;
  /** Semantic keyword mention + short-window sticky conversation wakeup */
  wakeup?: WakeupConfig;
  /** Circadian clock & daily routine awareness */
  circadian?: CircadianConfig;
  /** Real-world weather perception & state transition machine */
  weather?: WeatherConfig;
  /** Gregorian & Chinese lunar holiday / calendar rhythm state machine */
  calendar?: CalendarConfig;
  /** Energy & fatigue simulation */
  energy?: EnergyConfig;
  /** Non-owner harassment 4-stage escalation -> silence */
  harassmentEscalation?: HarassmentEscalationConfig;
}

export type CircadianPhaseId =
  | "sleeping"
  | "early_morning"
  | "morning_startup"
  | "morning_focus"
  | "noon_nap"
  | "afternoon_focus"
  | "late_afternoon"
  | "evening_tired"
  | "evening_relax"
  | "late_night_drop";

export interface CircadianSnapshot {
  phase: CircadianPhaseId;
  timeLabel: string;
  weekdayLabel: string;
  timezone: string;
  totalMin: number;
  isWeekend: boolean;
  isLateNight: boolean;
  isSleeping: boolean;
  hint: string;
}

export type HarassmentStage = 0 | 1 | 2 | 3;

export interface HarassmentOutcome {
  stage: HarassmentStage;
  annoyance: number;
  delta: number;
  gainMultiplier: number;
  muted: boolean;
  muteRemainingSec: number;
  moodNotice?: string;
}

export interface EnergySnapshot {
  energy: number; // 0..100
  baseline: number; // 0..100
  debt: number; // 0..maxDebt
  isSleeping: boolean;
  fatigueLabel: "sleeping" | "exhausted" | "tired" | "mild" | "fresh";
  hint?: string;
}

export type WeatherConditionId =
  | "clear"
  | "cloudy"
  | "fog"
  | "rain"
  | "heavy_rain"
  | "storm"
  | "snow";

export type WeatherTransitionKind =
  | "steady"
  | "just_rained"
  | "rain_stopped"
  | "just_snowed"
  | "temp_drop";

export interface WeatherSnapshot {
  location: string;
  condition: WeatherConditionId;
  conditionLabel: string;
  tempC: number;
  apparentC: number;
  humidity: number;
  windKmh: number;
  isHarsh: boolean;
  thermalTag?: "cold" | "hot";
  windy: boolean;
  transition: WeatherTransitionKind;
  updatedAt: number;
  ownerHint: string;
  memberHint?: string;
}

export type CalendarStateId =
  | "holiday"
  | "eve"
  | "holiday_period"
  | "friday_evening"
  | "weekend"
  | "workday";

export interface CalendarSnapshot {
  state: CalendarStateId;
  dateLabel: string;
  weekdayLabel: string;
  lunarLabel: string;
  /** Holiday / festival / special day name when applicable */
  occasion?: string;
  /** True when today is a public holiday, weekend, or holiday week (relaxes circadian busy-workday tone) */
  isRestDay: boolean;
  hint?: string;
}
