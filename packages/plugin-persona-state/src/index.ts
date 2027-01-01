import {
  accountRoomId,
  type EmbeddingInputGuard,
  evaluateInputGuardOnce,
  isDecisionModerationBlocked,
  Logger,
  Schema,
  Service,
  type InputGuardDecision,
  type MegrezBotConfig,
  resolveDefaultBot,
  resolveMessageRoute,
  type MegrezSessionExtensions,
} from "@megrez/core";
import type { Context, Plugin, Schema as SchemaType } from "cordis";

import { evaluateCalendar } from "./calendar.js";
import { evaluateCircadian, getSleepCycleInfo } from "./circadian.js";
import { EnergyTracker } from "./energy.js";
import { getEnergyCoupling, HarassmentTracker } from "./harassment.js";
import { PersonaStateStore } from "./store.js";
import type {
  CircadianPhaseId,
  EnergySnapshot,
  PersonaStatePluginConfig,
  WeatherTransitionKind,
} from "./types.js";
import { findMatchedKeyword, SemanticWakeupEngine } from "./wakeup.js";
import { WeatherTracker } from "./weather.js";

const logger = new Logger("persona-state");

declare module "cordis" {
  interface Context {
    personaState: PersonaStateService;
  }
}

function appendContextPrefix(ext: MegrezSessionExtensions, block: string): void {
  const trimmed = block.trim();
  if (!trimmed) return;
  ext.megrezContextPrefix = ext.megrezContextPrefix?.trim()
    ? `${ext.megrezContextPrefix.trim()}\n\n${trimmed}`
    : trimmed;
}

const PHASE_LABELS_ZH: Record<CircadianPhaseId, string> = {
  sleeping: "睡眠静默（06:30 醒）",
  early_morning: "刚醒缓神",
  morning_startup: "早班开机",
  morning_focus: "上午工作",
  noon_nap: "午休犯困",
  afternoon_focus: "下午主力",
  late_afternoon: "临近下班",
  evening_tired: "刚下班累",
  evening_relax: "晚间休息",
  late_night_drop: "深夜临睡",
};

const WEATHER_TRANSITION_ZH: Partial<Record<WeatherTransitionKind, string>> = {
  just_rained: "刚起雨",
  rain_stopped: "雨刚停",
  just_snowed: "刚飘雪",
  temp_drop: "明显降温",
};

const FATIGUE_LABELS_ZH: Record<EnergySnapshot["fatigueLabel"], string> = {
  sleeping: "睡眠中",
  exhausted: "见底",
  tired: "疲惫",
  mild: "平稳",
  fresh: "精神",
};

function formatShortDuration(sec: number): string {
  if (sec >= 60) return `${Math.ceil(sec / 60)}m`;
  return `${sec}s`;
}

function resolveAccountRoomId(
  platform: string | undefined,
  accountId: string | undefined,
  channelId: string | undefined,
): string | null {
  const p = platform?.trim();
  const a = accountId?.trim();
  const c = channelId?.trim();
  return p && a && c ? accountRoomId(p, a, c) : null;
}

/**
 * Platform-agnostic RP Persona State Engine (`ctx.personaState`).
 *
 * Combines:
 * - Circadian local-time & schedule awareness
 * - Persistent Bot energy / fatigue simulation
 * - Persistent non-owner 4-stage harassment escalation -> hard silence (powered by Gemini Decision 1)
 */
export class PersonaStateService extends Service<PersonaStatePluginConfig> {
  static readonly inject = {
    optional: ["health", "team"],
  };

  private store!: PersonaStateStore;
  private inputGuard: EmbeddingInputGuard | null = null;
  private wakeup!: SemanticWakeupEngine;
  private weather!: WeatherTracker;
  private energy!: EnergyTracker;
  private harassment!: HarassmentTracker;

  constructor(ctx: Context, config: PersonaStatePluginConfig = {}) {
    super(ctx, "personaState", true);
    this.config = config;
  }

  private matchesConfiguredBot(bot: MegrezBotConfig): boolean {
    const allow = this.config.bots;
    if (!allow || allow.length === 0) {
      return !this.ctx.get("team")?.isMainBot(bot.id);
    }
    const lower = new Set(allow.map((s) => s.trim().toLowerCase()).filter(Boolean));
    return (
      lower.has(bot.id.toLowerCase()) ||
      lower.has(bot.name.toLowerCase()) ||
      (bot.aliases ?? []).some((a) => lower.has(a.toLowerCase()))
    );
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.get("health")?.claim("persona-state", this.ctx);
    this.store = new PersonaStateStore(this.config.dbFile);

    if (Object.prototype.hasOwnProperty.call(this.config, "inputGuard")) {
      throw new Error(
        "persona-state no longer accepts inputGuard config; configure agent.inputGuard as the independent moderation policy.",
      );
    }
    const effectiveGuardCfg = this.ctx.root.megrezAgentPolicy?.inputGuard ?? {};
    const rootGuard = (
      this.ctx.root as unknown as { megrezInputGuard?: EmbeddingInputGuard }
    ).megrezInputGuard;
    if (effectiveGuardCfg.enabled) {
      if (!rootGuard || !rootGuard.enabled) {
        throw new Error(
          "persona-state requires an active independent input guard policy for enabled agent.inputGuard; no guard capability is mounted.",
        );
      }
    }
    this.inputGuard = rootGuard ?? null;

    this.energy = new EnergyTracker(
      this.store,
      this.config.energy,
      this.config.circadian?.timezone,
    );
    this.harassment = new HarassmentTracker(
      this.store,
      this.config.harassmentEscalation,
    );
    this.wakeup = new SemanticWakeupEngine(
      this.config.wakeup,
      effectiveGuardCfg,
    );
    this.weather = new WeatherTracker(this.store, this.config.weather);
    this.weather.start();

    const circadianEnabled = this.config.circadian?.enabled !== false;
    const calendarEnabled = this.config.calendar?.enabled !== false;

    // Middleware runs after channel enhancers (e.g. snowluma) and before MegrezAgentPlugin fallback
    this.ctx.middleware(async (session, next) => {
      if (session.argv?.command) return next();
      const incomingSignals = session.evaluateTurnSignals();
      if (incomingSignals.rejected) return;
      if (incomingSignals.suppressed) return next();

      const policy = this.ctx.root.megrezAgentPolicy ?? {};
      const ext = session as unknown as MegrezSessionExtensions;
      const isDirect = Boolean(session.isDirect);
      const roomPlatform = session.platform?.trim() ?? "";
      const roomAccountId = session.selfId?.trim() ?? "";
      const groupChannelId = (session.guildId || session.channelId || "").trim();
      const groupRoomId = !isDirect
        ? resolveAccountRoomId(roomPlatform, roomAccountId, groupChannelId)
        : null;
      const directTarget = (session.channelId || session.userId || "").trim();
      const directRoomId =
        isDirect && directTarget
          ? resolveAccountRoomId(
              roomPlatform,
              roomAccountId,
              `dm:${directTarget}`,
            )
          : null;
      const route = resolveMessageRoute(this.ctx, session);
      const { rawText } = route;
      let resolved = route.bot ? { bot: route.bot, matchedAlias: route.matchedAlias } : null;
      // If default bot isn't a persona-state bot (e.g. Telegram/multi-bot room), check if a
      // configured persona bot's keyword or active sticky window matches this group message.
      if (
        (!resolved || !this.matchesConfiguredBot(resolved.bot)) &&
        !isDirect &&
        groupRoomId &&
        this.wakeup.enabled
      ) {
        const team = this.ctx.get("team");
        const candidates = (team?.listBots() ?? []).filter((b) =>
          this.matchesConfiguredBot(b),
        );
        for (const cand of candidates) {
          const otherNames = new Set<string>();
          for (const other of team?.listBots() ?? []) {
            if (other.id === cand.id) continue;
            for (const n of [other.id, other.name, ...(other.aliases ?? [])]) {
              if (n?.trim()) otherNames.add(n.trim().toLowerCase());
            }
          }
          const kws = this.wakeup.resolveKeywords(cand, otherNames, policy.aliases ?? []);
          if (
            findMatchedKeyword(rawText, kws) ||
            (session.userId &&
              this.wakeup.getActiveSticky(cand.id, groupRoomId, session.userId))
          ) {
            resolved = { bot: cand, matchedAlias: false };
            break;
          }
        }
      }
      if (!resolved || !this.matchesConfiguredBot(resolved.bot)) {
        return next();
      }

      const botId = resolved.bot.id;
      const platform = roomPlatform;
      const roomId = isDirect ? directRoomId : groupRoomId;
      if (!roomId) return next();
      const userId = session.userId ?? "";
      const senderIsOwner = session.verifiedOwner === true;
      let inputGuardVerdict: InputGuardDecision | undefined;
      const inputGuard = this.inputGuard;
      if (
        !isDirect &&
        !senderIsOwner &&
        userId &&
        rawText &&
        inputGuard?.enabled
      ) {
        inputGuardVerdict = await evaluateInputGuardOnce(
          inputGuard,
          session,
          {
            roomId,
            text: rawText,
            recentGroupLines: ext.megrezRecentGroupLines,
            recentUserMessages: this.harassment.getRecentMessages(
              botId,
              roomId,
              userId,
            ),
          },
        );
        if (!inputGuardVerdict.allowed) {
          logger.info(
            `[${botId}] InputGuard rejected message in ${roomId} from ${userId} (reason=${inputGuardVerdict.reason}, ${inputGuardVerdict.latencyMs}ms)`,
          );
          session.signalTurn({
            action: "reject",
            reason: `input-guard:${inputGuardVerdict.reason}`,
          });
          return;
        }
      }

      const nowDate = new Date();
      const nowMs = nowDate.getTime();
      const calendar = calendarEnabled
        ? evaluateCalendar(this.config.calendar, nowDate)
        : null;
      const circadian = evaluateCircadian(this.config.circadian, nowDate, {
        isRestDay: calendar?.isRestDay,
      });
      const sleepInfo = getSleepCycleInfo(nowDate, this.config.circadian?.timezone);
      const preEnergySnap = this.energy.peek(botId, nowDate);

      // 00:30–06:30 sleeping gate: group members get 0-token silence; Owner still gets a sleepy response
      if (!isDirect && !senderIsOwner && this.energy.enabled && circadian.isSleeping) {
        session.signalTurn({ action: "suppress", reason: "persona-sleeping" });
        return next();
      }

      // In group chats: explicit hard triggers bypass wakeup judge; otherwise run keyword + sticky Decision 1 wakeup
      let fusedVerdict: InputGuardDecision | undefined;
      if (!isDirect) {
        if (userId) {
          this.wakeup.observeRoomMessage(botId, roomId, userId);
        }

        // Fast RAM mute gate: ensure muted non-owners cannot bypass mute via downstream
        // plugins (e.g. X-link handoff) even when they didn't explicitly mention the bot.
        if (!senderIsOwner && userId && this.harassment.enabled) {
          const muteState = this.harassment.isMuted(
            botId,
            roomId,
            userId,
            nowMs,
            sleepInfo.lastWakeTs,
          );
          if (muteState.muted) {
            session.signalTurn({ action: "suppress", reason: "persona-muted" });
            return next();
          }
        }

        const groupPolicy = session.megrezGroupPolicy ?? "mention";
        const { leadingAtOther, quotedSelf } = route;
        const hasOwnImages = (session.elements ?? []).some(
          (el) => el.type === "img",
        );
        // Quote-replying to the bot with text goes through semantic wakeup ("quote") so
        // conversational closures/laughter ("嗯嗯哈哈哈", "收到", "哈哈") are ignored cleanly.
        const isHardTrigger =
          groupPolicy === "always" ||
          Boolean(session.stripped?.atSelf) ||
          Boolean(session.stripped?.appel) ||
          (quotedSelf && hasOwnImages && !rawText) ||
          Boolean(session.evaluateTurnSignals().wake?.bypassMention);

        if (!isHardTrigger) {
          if (leadingAtOther) {
            return next();
          }
          if (!rawText) {
            if (quotedSelf) {
              session.signalTurn({
                action: "suppress",
                reason: "persona-bare-quote",
              });
            }
            return next();
          }

          if (this.wakeup.enabled) {
            const otherBotNames = new Set<string>();
            for (const other of this.ctx.get("team")?.listBots() ?? []) {
              if (other.id === botId) continue;
              for (const n of [other.id, other.name, ...(other.aliases ?? [])]) {
                if (n?.trim()) otherBotNames.add(n.trim().toLowerCase());
              }
            }
            const keywords = this.wakeup.resolveKeywords(
              resolved.bot,
              otherBotNames,
              policy.aliases ?? [],
            );
            const matchedKw = findMatchedKeyword(rawText, keywords);

            // Only allow sticky follow-up when user isn't currently annoyed (using decayed score!)
            const effHarass =
              !senderIsOwner && userId
                ? this.harassment.getEffectiveAnnoyance(botId, roomId, userId, nowMs, {
                    energy: preEnergySnap.energy,
                    lastWakeTs: sleepInfo.lastWakeTs,
                  })
                : null;
            const stickyAllowed =
              senderIsOwner ||
              !effHarass ||
              effHarass.annoyance < (this.config.harassmentEscalation?.stage1Threshold ?? 1.0);
            const activeSticky =
              !quotedSelf && !matchedKw && stickyAllowed && userId
                ? this.wakeup.getActiveSticky(botId, roomId, userId)
                : null;

            if (!quotedSelf && !matchedKw && !activeSticky) {
              return next();
            }

            const reason: "quote" | "keyword" | "sticky" = quotedSelf
              ? "quote"
              : matchedKw
                ? "keyword"
                : "sticky";
            const verdict = await this.wakeup.judge({
              reason,
              bot: resolved.bot,
              keywords,
              speakerName: session.username || userId || "user",
              speakerIsOwner: senderIsOwner,
              rawText,
              quotedBotMessage: quotedSelf ? session.quote?.content : undefined,
              recentGroupLines: ext.megrezRecentGroupLines,
              lastBotReply: activeSticky?.lastBotReply,
            });

            if (verdict.moderation) {
              const mod = verdict.moderation;
              const blocked = isDecisionModerationBlocked(mod);
              fusedVerdict = {
                allowed: !blocked,
                engine: "decision",
                reason: `decision_${mod.intent}`,
                category: mod.intent,
                intent: mod.intent,
                intentConfidence: mod.intentConfidence,
                harassmentScore: mod.harassmentScore,
                repetitiveProb: mod.repetitiveProb,
                latencyMs: verdict.latencyMs,
              };
            }

            if (fusedVerdict && !fusedVerdict.allowed) {
              logger.info(
                `[${botId}] InputGuard hard-rejected fused wakeup in ${roomId} from ${userId} (reason=${fusedVerdict.reason}, ${fusedVerdict.latencyMs}ms)`,
              );
              session.signalTurn({
                action: "reject",
                reason: `input-guard:${fusedVerdict.reason}`,
              });
              return;
            }

            logger.info(
              `[${botId}] Wakeup(${verdict.reason}${matchedKw ? `:${matchedKw}` : ""}) ${roomId} user=${userId} owner=${senderIsOwner} choice=${verdict.choice} prob=${verdict.prob} (th=${verdict.threshold}, ${verdict.latencyMs}ms)${verdict.error ? ` err=${verdict.error}` : ""} -> ${verdict.shouldWake ? "WAKE" : "IGNORE"}`,
            );

            if (!verdict.shouldWake) {
              session.signalTurn({
                action: "suppress",
                reason: `persona-wakeup-ignore:${verdict.reason}`,
              });
              if (verdict.reason === "sticky" && userId) {
                this.wakeup.clearSticky(botId, roomId, userId);
              }
              return next();
            }

            if (!session.evaluateTurnSignals().wake) {
              session.signalTurn({
                action: "wake",
                reason: `persona:${verdict.reason}`,
                bypassMention: true,
                botId,
              });
            }
          } else {
            if (!quotedSelf && !resolved.matchedAlias && !route.matchedGlobalAlias) {
              return next();
            }
          }
        }
      }

      // 1. Non-owner harassment escalation state machine + Gemini Decision 1 screening (Owner exempt)
      let moodNotice: string | undefined;
      let isHarassmentTurn = false;
      if (!isDirect && !senderIsOwner) {
        if (userId && this.harassment.enabled) {
          const muteState = this.harassment.isMuted(
            botId,
            roomId,
            userId,
            nowMs,
            sleepInfo.lastWakeTs,
          );
          if (muteState.muted) {
            logger.info(
              `[${botId}] Silently ignoring muted user ${userId} in ${roomId} (${muteState.remainingSec}s remaining)`,
            );
            session.signalTurn({
              action: "suppress",
              reason: "persona-muted",
            });
            return next();
          }
        }

        let verdict: InputGuardDecision | undefined =
          fusedVerdict ?? inputGuardVerdict;

        if (verdict && !verdict.allowed) {
          logger.info(
            `[${botId}] InputGuard rejected message in ${roomId} from ${userId} (reason=${verdict.reason}, ${verdict.latencyMs}ms)`,
          );
          session.signalTurn({
            action: "reject",
            reason: `input-guard:${verdict.reason}`,
          });
          return;
        }

        if (userId && this.harassment.enabled) {
          const outcome = this.harassment.record(
            botId,
            roomId,
            userId,
            rawText,
            verdict,
            nowMs,
            {
              energy: preEnergySnap.energy,
              lastWakeTs: sleepInfo.lastWakeTs,
            },
          );
          isHarassmentTurn = outcome.delta > 0;
          if (outcome.stage > 0 || (verdict && !verdict.allowed)) {
            logger.info(
              `[${botId}] Harassment ${roomId} user=${userId} stage=${outcome.stage} annoyance=${outcome.annoyance} (+${outcome.delta}, mul=${outcome.gainMultiplier}x, E=${preEnergySnap.energy}) intent=${verdict?.intent ?? "-"} score=${verdict?.harassmentScore ?? "-"} rep=${verdict?.repetitiveProb ?? "-"}${outcome.muted ? ` -> MUTED ${outcome.muteRemainingSec}s` : ""}`,
            );
          }
          if (outcome.muted) {
            session.signalTurn({
              action: "suppress",
              reason: "persona-muted-stage3",
            });
            return next();
          }
          moodNotice = outcome.moodNotice;
        }
      }

      // 2. Calendar + Circadian time awareness + Weather + 24h energy curve context
      const weatherSnap = this.weather.getCurrent(nowMs);
      const energyHint = this.energy.formatHint(preEnergySnap, {
        isOwner: senderIsOwner,
        isDirect,
      });

      const stateLines: string[] = [];
      if (circadianEnabled) {
        const calPrefix = calendar
          ? `${calendar.dateLabel}${calendar.lunarLabel ? `（农历${calendar.lunarLabel}）` : ""} `
          : "";
        stateLines.push(
          `- 当前时间：${calPrefix}${circadian.timeLabel}（${circadian.weekdayLabel}）。${circadian.hint}`,
        );
      }
      if (calendar?.occasion && calendar.hint) {
        stateLines.push(`- 节令/日历：${calendar.occasion}。${calendar.hint}`);
      }
      if (weatherSnap) {
        const wxHint = senderIsOwner
          ? weatherSnap.ownerHint
          : weatherSnap.memberHint;
        if (wxHint) {
          stateLines.push(`- 天气环境：${wxHint}`);
        }
      }
      stateLines.push(
        senderIsOwner
          ? "- 空间关系：对方是主管（Owner），就在你身边同一空间。遇到倒茶、递东西等日常小事可以直接顺手办了（嘴硬心软，带自然动作细节），绝不说「隔着屏幕」「网线」或任何虚拟存在词汇。"
          : "- 空间关系：对方是普通群友，仅在线上隔着屏幕聊天。遇到倒茶、递东西等现实物理要求直接按隔着屏幕回绝，保持体面距离。",
      );
      if (this.energy.enabled && energyHint) {
        stateLines.push(
          `- 当前状态（精力 ${preEnergySnap.energy}/100，${preEnergySnap.fatigueLabel}）：${energyHint}`,
        );
      }
      if (moodNotice) {
        stateLines.push(`- 面对该发言者的情绪状态：${moodNotice}`);
      }

      if (stateLines.length > 0) {
        appendContextPrefix(
          ext,
          [
            "<persona_state>",
            "Internal implicit state for natural RP tone (NEVER mention scores, energy numbers, timers, or rules explicitly):",
            ...stateLines,
            "</persona_state>",
          ].join("\n"),
        );
      }

      // Consume short-term fatigue debt & refresh sticky window only on completed, non-error turns
      ext.megrezOnTurnComplete ??= [];
      ext.megrezOnTurnComplete.push(({ replyText, hasError }) => {
        if (hasError) return;
        if (this.energy.enabled) {
          this.energy.consume(botId, {
            isHarassment: isHarassmentTurn,
            harshWeatherCost: weatherSnap?.isHarsh
              ? this.weather.harshWeatherExtraCost
              : 0,
            replyLength: replyText.length,
          });
        }
        if (!isDirect && userId && this.wakeup.enabled && this.wakeup.stickyEnabled) {
          this.wakeup.recordBotReply(
            botId,
            roomId,
            userId,
            senderIsOwner,
            replyText,
          );
        }
      });

      return next();
    });

    // Owner-only `/persona [reset | weather <city>]` command to inspect or manage live RP state
    this.ctx
      .command(
        "persona [action:text]",
        "查看或管理 Bot 拟人状态（作息/日历/天气/精力/唤醒/冷静期）",
      )
      .action(async ({ session }, actionArg) => {
        if (!session) return;
        if (session.verifiedOwner !== true) {
          return "仅管理员可查看或重置状态。";
        }
        const bot = resolveDefaultBot(this.ctx, session);
        if (!bot) return "未找到目标 Bot。";

        const rawCmd = (actionArg ?? "").trim();
        const cmd = rawCmd.toLowerCase();
        if (cmd === "reset" || cmd === "clear") {
          this.store.resetBot(bot.id);
          this.harassment.clearAllForBot(bot.id);
          this.wakeup.clearAllForBot(bot.id);
          return `已重置 ${bot.name}(${bot.id}) 的精力值、粘滞窗口与冷静期名单。`;
        }
        if (cmd.startsWith("weather")) {
          if (!this.weather.enabled) {
            return "天气状态机当前未启用。";
          }
          const city = rawCmd.slice("weather".length).trim();
          try {
            const snap = city
              ? await this.weather.setLocation(city)
              : await this.weather.refresh();
            if (!snap) return "暂时无法获取天气数据，请稍后再试。";
            return `天气已更新：${snap.location} · ${snap.conditionLabel} ${snap.tempC}°C（体感 ${snap.apparentC}°C，湿度 ${snap.humidity}%，风速 ${snap.windKmh}km/h，状态=${snap.transition}）`;
          } catch (err) {
            return `天气更新失败：${err instanceof Error ? err.message : String(err)}`;
          }
        }

        const now = Date.now();
        const nowDate = new Date(now);
        const calendar = calendarEnabled
          ? evaluateCalendar(this.config.calendar, nowDate)
          : null;
        const circadian = evaluateCircadian(this.config.circadian, nowDate, {
          isRestDay: calendar?.isRestDay,
        });
        const sleepInfo = getSleepCycleInfo(nowDate, this.config.circadian?.timezone);
        const weatherSnap = this.weather.getCurrent(now);
        const energySnap = this.energy.peek(bot.id, nowDate);
        const coupling = getEnergyCoupling(energySnap.energy);
        const stage1Th = this.config.harassmentEscalation?.stage1Threshold ?? 1.0;
        const stage2Th = this.config.harassmentEscalation?.stage2Threshold ?? 2.5;
        const currentRoomId = session.isDirect
          ? null
          : resolveAccountRoomId(
              session.platform,
              session.selfId,
              session.guildId || session.channelId,
            );
        if (!session.isDirect && !currentRoomId) {
          return "缺少账号或群标识，无法查询当前群状态。";
        }
        const rawActive = this.store.listActiveHarassments(bot.id, now);
        const active = rawActive
          .filter((item) => !currentRoomId || item.roomId === currentRoomId)
          .map((item) => {
            const eff = this.harassment.getEffectiveAnnoyance(
              bot.id,
              item.roomId,
              item.userId,
              now,
              { energy: energySnap.energy, lastWakeTs: sleepInfo.lastWakeTs },
            );
            return {
              ...item,
              annoyance: eff.annoyance,
              mutedUntil: eff.mutedUntil,
              warned: eff.warned,
            };
          })
          .filter((item) => item.mutedUntil > now || item.annoyance >= stage1Th);

        const lunarPart = calendar?.lunarLabel ? ` 农历${calendar.lunarLabel}` : "";
        const datePrefix = calendar ? `${calendar.dateLabel}${lunarPart} ` : "";
        const occasionSuffix = calendar?.occasion ? `（${calendar.occasion}）` : "";
        const lines = [
          `${bot.name} (${bot.id})`,
          `- 时间：${datePrefix}${circadian.weekdayLabel} ${circadian.timeLabel}${occasionSuffix} · ${PHASE_LABELS_ZH[circadian.phase]}`,
        ];
        if (this.weather.enabled) {
          if (weatherSnap) {
            const trans = WEATHER_TRANSITION_ZH[weatherSnap.transition];
            lines.push(
              `- 天气：${weatherSnap.location} ${weatherSnap.conditionLabel} ${weatherSnap.tempC}°C（体感 ${weatherSnap.apparentC}°C${trans ? ` · ${trans}` : ""}）`,
            );
          } else {
            lines.push(`- 天气：${this.config.weather?.location || "南京"}（获取中）`);
          }
        }
        if (this.energy.enabled) {
          if (energySnap.isSleeping) {
            lines.push("- 精力：0/100（睡眠中）");
          } else {
            const debtStr =
              energySnap.debt >= 1 ? `，疲劳 -${Math.round(energySnap.debt)}` : "";
            lines.push(
              `- 精力：${energySnap.energy}/100（${FATIGUE_LABELS_ZH[energySnap.fatigueLabel]}${debtStr}｜烦躁 ${coupling.gainMultiplier}x）`,
            );
          }
        }

        const formatHarassEntry = (item: (typeof active)[number]): string => {
          const target = currentRoomId ? item.userId : `${item.roomId} / ${item.userId}`;
          if (item.mutedUntil > now) {
            const rem = formatShortDuration(Math.ceil((item.mutedUntil - now) / 1000));
            return `${target} · S3 静默 ${rem}`;
          }
          const stageTag =
            item.annoyance >= stage2Th || item.warned ? "S2 通牒" : "S1";
          return `${target} · ${stageTag}（${item.annoyance.toFixed(1)}）`;
        };

        if (active.length === 0) {
          lines.push("- 烦躁：无");
        } else if (active.length === 1 && active[0]) {
          lines.push(`- 烦躁：${formatHarassEntry(active[0])}`);
        } else {
          lines.push("- 烦躁：");
          for (const item of active) {
            lines.push(`  · ${formatHarassEntry(item)}`);
          }
        }
        return lines.join("\n");
      });

    const botsTag = this.config.bots?.length
      ? this.config.bots.join(",")
      : "non-main";
    const guardTag = this.inputGuard?.enabled ? this.inputGuard.engine : "off";
    const wakeupTag = this.wakeup.enabled
      ? `decision(sticky=${this.wakeup.stickyEnabled ? `${Math.round(this.wakeup.ownerStickyWindowMs / 1000)}s/${Math.round(this.wakeup.memberStickyWindowMs / 1000)}s` : "off"})`
      : "off";
    const weatherTag = this.weather.enabled
      ? this.config.weather?.location?.trim() || "南京"
      : "off";
    const detail = `bots=[${botsTag}] guard=${guardTag} wakeup=${wakeupTag} circadian=${circadianEnabled ? "on" : "off"} calendar=${calendarEnabled ? "on" : "off"} weather=${weatherTag} energy=${this.energy.enabled ? "on" : "off"}`;
    reporter?.ok(detail);
    logger.info(`PersonaState ready (${detail})`);
  }

  protected async stop(): Promise<void> {
    this.weather?.stop();
    this.inputGuard = null;
    this.store?.close();
  }
}

export const name = "persona-state";

export const Config: SchemaType<PersonaStatePluginConfig> = Schema.object({
  bots: Schema.array(String),
  dbFile: Schema.string(),
  wakeup: Schema.any(),
  circadian: Schema.any(),
  calendar: Schema.any(),
  weather: Schema.any(),
  energy: Schema.any(),
  harassmentEscalation: Schema.any(),
}) as SchemaType<PersonaStatePluginConfig>;

export function apply(
  ctx: Context,
  config: PersonaStatePluginConfig = {},
): void {
  ctx.plugin(PersonaStateService as unknown as Plugin.Object<Context, any>, config);
}

export * from "./calendar.js";
export * from "./circadian.js";
export * from "./energy.js";
export * from "./harassment.js";
export * from "./store.js";
export * from "./types.js";
export * from "./wakeup.js";
export * from "./weather.js";
