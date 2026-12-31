import { mkdirSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  resolveDefaultBot,
  resolveMegrezHome,
  resolveMessageRoute,
  h,
  isExplicitOwner,
  Logger,
  Schema,
  Service,
  type Bot,
  type MegrezBotConfig,
  type MegrezSessionExtensions,
} from "@megrez/core";
import type { Context, Plugin, Schema as SchemaType } from "cordis";

import { FishAudioClient, sanitizeSpeechText } from "./client.js";
import {
  classifyInboundVoiceIntent,
  decideOutboundModality,
} from "./router.js";
import { FishTtsStateStore } from "./store.js";
import type {
  BotVoicePreset,
  FishAudioFormat,
  FishTtsPluginConfig,
  FishVoiceMode,
} from "./types.js";

const logger = new Logger("fish-tts");

declare module "cordis" {
  interface Context {
    fishTts: FishTtsService;
  }
}

interface ResolvedBotVoice {
  botId: string;
  referenceId: string;
  label?: string;
  speed: number;
  volume: number;
  mode: FishVoiceMode;
}

function appendContextPrefix(ext: MegrezSessionExtensions, block: string): void {
  const trimmed = block.trim();
  if (!trimmed) return;
  ext.megrezContextPrefix = ext.megrezContextPrefix?.trim()
    ? `${ext.megrezContextPrefix.trim()}\n\n${trimmed}`
    : trimmed;
}

function normalizeVoiceEntry(
  raw: string | BotVoicePreset | undefined,
): BotVoicePreset | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") {
    const id = raw.trim();
    return id ? { referenceId: id } : undefined;
  }
  const id = raw.referenceId?.trim();
  if (!id) return undefined;
  return {
    referenceId: id,
    label: raw.label?.trim() || undefined,
    speed: raw.speed,
    volume: raw.volume,
  };
}

function parseVoiceMode(raw?: string): FishVoiceMode | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "off" || s === "manual" || s === "smart" || s === "always") {
    return s;
  }
  return null;
}

function buildFishTtsPromptSection(opts: {
  model: string;
  maxChars: number;
  ownerOnly: boolean;
  defaultMode: FishVoiceMode;
}): string {
  const permissionLines = opts.ownerOnly
    ? [
        "- Strict permission rule (Owner-only):",
        "  - Voice replies and `speak_voice` are EXCLUSIVELY for `role:owner`. NEVER call `speak_voice` for `role:member` (non-owner group members).",
        "  - If a non-owner asks you to send a voice message or speak aloud, politely/coolly brush it off in text (keep it in-character without mentioning system rules).",
      ]
    : [];

  const routingLines =
    opts.defaultMode === "smart" || opts.defaultMode === "always"
      ? [
          "- Smart automatic voice routing is ACTIVE:",
          "  - When `role:owner` asks you to send a voice message / read something aloud, sends you a voice message, or chats casually in short lines: simply write your natural, concise spoken reply directly in your response — the platform automatically converts eligible short spoken replies into your character voice message (and automatically keeps research results, links, code, and long answers as text).",
          "  - You do NOT need to call `speak_voice` for ordinary voice replies! Only call `speak_voice` explicitly if you want to send BOTH a voice clip AND a separate structured text/link block in the same turn, or want to specify custom `speed`/`voice_id`.",
        ]
      : [
          "- When to call `speak_voice`:",
          opts.ownerOnly
            ? "  - When `role:owner` asks you to send a voice message, speak, read something aloud, say goodnight/wake-up call, or hear your voice."
            : "  - Whenever the user explicitly asks you to send a voice message, speak, or read something aloud.",
        ];

  return [
    "<fish_tts_capabilities>",
    `You have your own character voice powered by Fish Audio (\`${opts.model}\`).`,
    ...permissionLines,
    ...routingLines,
    "- Spoken style rules when replying by voice:",
    `  - Keep spoken lines concise and natural (within ${opts.maxChars} chars), like a real voice message.`,
    "  - Write pure spoken words without Markdown or stage directions like `*叹气*` or `（递茶）` when replying to an explicit voice request.",
    "  - Optional Fish Audio S3 inline cues like `(sighing)`, `(laughing)`, `(whispering)` are supported sparingly when natural.",
    "- If you explicitly called `speak_voice`, do NOT repeat the same spoken text verbatim in your final text reply.",
    "</fish_tts_capabilities>",
  ].join("\n");
}

/**
 * Platform-agnostic Fish Audio TTS plugin (`ctx.fishTts`).
 *
 * Uses Koishi's standard `h.audio(file://...)` element so any Koishi channel adapter
 * (SnowLuma QQ `sendGroupRecord`/`sendPrivateRecord`, Telegram voice, etc.) delivers
 * native voice messages seamlessly.
 */
export class FishTtsService extends Service<FishTtsPluginConfig> {
  static readonly inject = {
    optional: ["health", "team"],
  };

  private client!: FishAudioClient;
  private store!: FishTtsStateStore;
  private readonly roomCooldowns = new Map<string, number>();

  constructor(ctx: Context, config: FishTtsPluginConfig = {}) {
    super(ctx, "fishTts", true);
    this.config = config;
  }

  private isBotAllowed(bot: MegrezBotConfig | null, botIdFallback?: string): boolean {
    const allow = this.config.bots;
    if (allow && allow.length > 0) {
      const lower = new Set(allow.map((s) => s.trim().toLowerCase()).filter(Boolean));
      if (bot) {
        return (
          lower.has(bot.id.toLowerCase()) ||
          lower.has(bot.name.toLowerCase()) ||
          (bot.aliases ?? []).some((a) => lower.has(a.toLowerCase()))
        );
      }
      return Boolean(botIdFallback && lower.has(botIdFallback.toLowerCase()));
    }
    return Boolean(this.resolveVoiceForBot(bot, botIdFallback));
  }

  private lookupConfiguredVoice(
    bot: MegrezBotConfig | null,
    botIdFallback?: string,
  ): BotVoicePreset | undefined {
    const voices = this.config.voices ?? {};
    const candidates: string[] = [];
    if (bot) {
      candidates.push(bot.id, bot.name, ...(bot.aliases ?? []));
    }
    if (botIdFallback) candidates.push(botIdFallback);

    const lowerMap = new Map<string, BotVoicePreset>();
    for (const [k, v] of Object.entries(voices)) {
      const preset = normalizeVoiceEntry(v);
      if (preset) lowerMap.set(k.trim().toLowerCase(), preset);
    }

    for (const key of candidates) {
      const hit = lowerMap.get(key.trim().toLowerCase());
      if (hit) return hit;
    }

    const fallbackId = this.config.defaultVoiceId?.trim();
    return fallbackId ? { referenceId: fallbackId } : undefined;
  }

  resolveVoiceForBot(
    bot: MegrezBotConfig | null,
    botIdFallback?: string,
  ): ResolvedBotVoice | null {
    const botId = bot?.id ?? botIdFallback ?? "default";
    const configured = this.lookupConfiguredVoice(bot, botIdFallback);
    const persisted = this.store.getBot(botId);

    const referenceId =
      persisted.referenceId?.trim() || configured?.referenceId?.trim() || "";
    if (!referenceId) return null;

    const defaultMode: FishVoiceMode = this.config.mode ?? "smart";
    const resolvedMode: FishVoiceMode =
      persisted.mode ??
      (persisted.autoVoice !== undefined
        ? persisted.autoVoice
          ? "always"
          : "smart"
        : defaultMode);

    return {
      botId,
      referenceId,
      label: persisted.label || configured?.label,
      speed: persisted.speed ?? configured?.speed ?? this.config.speed ?? 1.0,
      volume: persisted.volume ?? configured?.volume ?? this.config.volume ?? 0,
      mode: resolvedMode,
    };
  }

  private pickPlatformBot(platform: string): Bot | undefined {
    const bots = (this.ctx.bots ?? []) as Bot[];
    // Universal.Status.ONLINE === 1 (do NOT check `b.online`, which is a method and always truthy!)
    const online = bots.filter((b) => b.platform === platform && b.status === 1);
    if (online.length > 0) return online[0];
    return bots.find((b) => b.platform === platform);
  }

  async synthesizeAndSend(opts: {
    text: string;
    referenceId: string;
    speed?: number;
    volume?: number;
    platform?: string;
    channelId?: string;
    userId?: string;
    isGroup?: boolean;
    directBot?: Bot;
  }): Promise<{
    delivered: boolean;
    filePath?: string;
    bytes: number;
    elapsedMs: number;
    cleanText: string;
  }> {
    const maxChars = Math.max(20, this.config.maxChars ?? 220);
    const cleanText = sanitizeSpeechText(opts.text);
    if (!cleanText) {
      throw new Error("语音文本为空，无法合成。");
    }
    const clippedText =
      cleanText.length > maxChars ? `${cleanText.slice(0, maxChars)}` : cleanText;

    const format: FishAudioFormat = this.config.format ?? "mp3";
    const result = await this.client.synthesize({
      text: clippedText,
      referenceId: opts.referenceId,
      format,
      mp3Bitrate: this.config.mp3Bitrate ?? 128,
      speed: opts.speed,
      volume: opts.volume,
    });

    const platform = opts.platform ?? "cli";
    const ext = format === "wav" ? "wav" : format === "opus" ? "opus" : "mp3";

    // CLI / offline mode: always persist output under ~/.megrez/tts-output/ and return file path
    if (platform === "cli") {
      const outDir = path.join(resolveMegrezHome(), "tts-output");
      mkdirSync(outDir, { recursive: true });
      const filePath = path.join(outDir, `fish-tts-${Date.now()}.${ext}`);
      await writeFile(filePath, result.buffer);
      return {
        delivered: false,
        filePath,
        bytes: result.buffer.byteLength,
        elapsedMs: result.elapsedMs,
        cleanText: clippedText,
      };
    }

    const targetBot = opts.directBot ?? this.pickPlatformBot(platform);
    if (!targetBot) {
      throw new Error(`未找到在线的 ${platform} 渠道 Bot，无法发送语音。`);
    }

    const isQqLike = platform === "qq" || platform === "onebot";
    let targetChannelId = opts.channelId?.trim() || "";
    if (!targetChannelId && opts.userId) {
      targetChannelId = isQqLike ? `private:${opts.userId}` : opts.userId;
    }
    if (!targetChannelId) {
      throw new Error("缺少目标会话 channelId，无法发送语音。");
    }
    // Normalize QQ / OneBot private channelId when caller only passed raw userId
    if (
      isQqLike &&
      opts.isGroup === false &&
      !targetChannelId.startsWith("private:")
    ) {
      targetChannelId = `private:${targetChannelId}`;
    }

    // OneBot adapter (`@megrez/channel-qq`) forwards URIs directly to remote/Docker OneBot -> send inline base64
    if (platform === "onebot") {
      const sentIds = await targetBot.sendMessage(
        targetChannelId,
        h.audio(result.buffer, result.contentType),
      );
      if (Array.isArray(sentIds) && sentIds.length === 0) {
        throw new Error(`渠道 ${platform} 未实际发送语音消息。`);
      }
      return {
        delivered: true,
        bytes: result.buffer.byteLength,
        elapsedMs: result.elapsedMs,
        cleanText: clippedText,
      };
    }

    const tmpFile = path.join(
      os.tmpdir(),
      `megrez-fish-tts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`,
    );
    await writeFile(tmpFile, result.buffer);
    try {
      const sentIds = await targetBot.sendMessage(
        targetChannelId,
        h.audio(pathToFileURL(tmpFile).href),
      );
      if (Array.isArray(sentIds) && sentIds.length === 0) {
        throw new Error(`渠道 ${platform} 暂不支持发送语音元素。`);
      }
    } finally {
      await unlink(tmpFile).catch(() => undefined);
    }

    return {
      delivered: true,
      bytes: result.buffer.byteLength,
      elapsedMs: result.elapsedMs,
      cleanText: clippedText,
    };
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.get("health")?.claim("fish-tts", this.ctx);
    this.store = new FishTtsStateStore(this.config.stateFile);
    this.client = new FishAudioClient({
      apiKey: this.config.apiKey,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      timeoutMs: this.config.timeoutMs,
    });

    const ownerOnly = this.config.ownerOnly !== false;
    const defaultMode: FishVoiceMode = this.config.mode ?? "smart";
    const maxChars = Math.max(20, this.config.maxChars ?? 220);
    const smartMaxChars = Math.max(20, this.config.smartMaxChars ?? 70);
    const smartVoiceRatio = Math.min(
      1,
      Math.max(0, this.config.smartVoiceRatio ?? 0.65),
    );
    const nonOwnerCooldownMs = Math.max(
      0,
      (this.config.nonOwnerCooldownSec ?? 30) * 1000,
    );

    // Inbound intent classifier + Outbound 0ms deterministic modality router (`megrezBeforeSendReply`).
    // Never touches System Prompt or invalidates Prefix Cache; gracefully falls back to text on TTS error.
    this.ctx.middleware(async (session, next) => {
      if (session.argv?.command) return next();
      const ext = session as unknown as MegrezSessionExtensions;
      const { rawText, bot } = resolveMessageRoute(this.ctx, session);
      if (!bot || !this.isBotAllowed(bot)) return next();

      const senderIsOwner = isExplicitOwner(
        this.ctx.root.megrezAgentPolicy?.owners,
        session.platform,
        session.userId,
      );
      const voice = this.resolveVoiceForBot(bot);
      if (!voice) return next();

      const inboundIntent = classifyInboundVoiceIntent({
        session,
        rawText,
        isOwner: senderIsOwner,
        ownerOnly,
        mode: voice.mode,
      });

      // Only add a tiny cache-safe User-turn hint when Owner explicitly asked for voice
      if (inboundIntent === "MUST_VOICE") {
        appendContextPrefix(
          ext,
          "<voice_request>Owner requested a spoken voice reply for this turn: reply directly in concise pure spoken Chinese (no Markdown, no stage directions like *叹气* or （动作）) — it will be converted into voice automatically.</voice_request>",
        );
      }

      ext.megrezBeforeSendReply ??= [];
      ext.megrezBeforeSendReply.push(async ({ botId, replyText, usedTools, isOwner }) => {
        if (!this.client.hasApiKey) return { handled: false };
        // Keep X/Twitter translation + commentary readable as text unless Owner explicitly asked for voice
        if (
          inboundIntent !== "MUST_VOICE" &&
          ext.megrezContextPrefix?.includes("<x_tweet_context>")
        ) {
          return { handled: false };
        }
        const liveVoice = this.resolveVoiceForBot(bot, botId);
        if (!liveVoice || liveVoice.mode === "off") return { handled: false };

        const decision = decideOutboundModality({
          mode: liveVoice.mode,
          inboundIntent,
          replyText,
          usedTools,
          isOwner,
          ownerOnly,
          smartMaxChars,
          readAloudMaxChars: maxChars,
          smartVoiceRatio,
        });

        if (decision.action === "suppress_text") {
          logger.info(
            `[${botId}] Outbound voice router suppressed redundant text (${decision.reason})`,
          );
          return { handled: true };
        }

        if (decision.action === "send_voice" && decision.spokenText) {
          try {
            const res = await this.synthesizeAndSend({
              text: decision.spokenText,
              referenceId: liveVoice.referenceId,
              speed: liveVoice.speed,
              volume: liveVoice.volume,
              platform: session.platform,
              channelId: session.channelId,
              userId: session.userId,
              isGroup: !session.isDirect,
              directBot: session.bot,
            });
            if (res.delivered) {
              logger.info(
                `[${botId}] Outbound router -> VOICE (${decision.reason}, ${res.bytes}B, ${res.elapsedMs}ms)`,
              );
              return { handled: true };
            }
          } catch (err) {
            logger.warn(
              `[${botId}] Outbound TTS failed (${err instanceof Error ? err.message : String(err)}); falling back to text`,
            );
          }
        }

        return { handled: false };
      });

      return next();
    });

    this.ctx.agentPrompts.add(
      {
        id: "megrez-fish-tts",
        order: 23,
        content: buildFishTtsPromptSection({
          model: this.client.model,
          maxChars,
          ownerOnly,
          defaultMode,
        }),
      },
      this.ctx,
    );

    await this.ctx.agentTools.registerTool<{
      text: string;
      voice_id?: string;
      speed?: number;
    }>(
      {
        name: "speak_voice",
        capability: "channel-social",
        description: `Synthesize and send a native voice message in the current chat using Fish Audio (${this.client.model}). Use pure conversational spoken text without Markdown or stage directions.`,
        exposure: "direct",
        annotations: { readOnlyHint: false },
        promptSnippet:
          "Speak out loud by sending a real voice message in the current chat using your character voice.",
        parameters: {
          type: "object",
          properties: {
            text: {
              type: "string",
              description: `Pure spoken words to say out loud (max ${maxChars} chars, no Markdown, no URLs, no bracketed action descriptions).`,
            },
            voice_id: {
              type: "string",
              description:
                "Optional Fish Audio reference_id override. Omit to use your default character voice.",
            },
            speed: {
              type: "number",
              description:
                "Optional speech speed multiplier (0.5 - 2.0, default 1.0).",
            },
          },
          required: ["text"],
        },
        execute: async (args, tctx) => {
          try {
            const rawText = typeof args.text === "string" ? args.text.trim() : "";
            if (!rawText) {
              return { text: "text is required for speak_voice.", isError: true };
            }

            const team = this.ctx.get("team");
            const botCfg = tctx.botId
              ? team?.findBotByRef(tctx.botId) ?? null
              : null;
            if (!this.isBotAllowed(botCfg, tctx.botId)) {
              return {
                text: `Voice synthesis is not enabled for Bot "${tctx.botId ?? "unknown"}".`,
                isError: true,
              };
            }

            // Strict Owner-only gate
            if (ownerOnly && !tctx.isOwner) {
              return {
                text: "Permission denied: speak_voice is restricted to role:owner only. Reply to non-owner users in text instead.",
                isError: true,
              };
            }

            // Check cooldown for non-Owner BEFORE synthesis (stamp ONLY after success)
            const cdKey = `${tctx.botId ?? "bot"}:${tctx.roomId ?? tctx.channelId ?? "room"}`;
            if (!tctx.isOwner && nonOwnerCooldownMs > 0) {
              const last = this.roomCooldowns.get(cdKey) ?? 0;
              const remainMs = nonOwnerCooldownMs - (Date.now() - last);
              if (remainMs > 0) {
                return {
                  text: `Voice cooldown active (${Math.ceil(remainMs / 1000)}s remaining for non-owner). Reply in text instead.`,
                  isError: true,
                };
              }
            }

            const resolved = this.resolveVoiceForBot(botCfg, tctx.botId);
            const referenceId =
              (typeof args.voice_id === "string" ? args.voice_id.trim() : "") ||
              resolved?.referenceId ||
              "";
            if (!referenceId) {
              return {
                text: "No Fish Audio reference_id configured for this Bot. Ask Owner to set one via `/voice.set <reference_id>`.",
                isError: true,
              };
            }

            const res = await this.synthesizeAndSend({
              text: rawText,
              referenceId,
              speed:
                typeof args.speed === "number" ? args.speed : resolved?.speed,
              volume: resolved?.volume,
              platform: tctx.platform,
              channelId: tctx.channelId,
              userId: tctx.userId,
              isGroup: tctx.isGroup,
            });

            if (!tctx.isOwner && nonOwnerCooldownMs > 0) {
              this.roomCooldowns.set(cdKey, Date.now());
            }

            if (res.delivered) {
              logger.info(
                `[${tctx.botId ?? "bot"}] Sent voice (${res.bytes}B, ${res.elapsedMs}ms, model=${this.client.model}) to ${tctx.platform}:${tctx.channelId}`,
              );
              return {
                text: `Voice message delivered (${res.bytes} bytes, ${res.elapsedMs}ms). Spoke: "${res.cleanText}". Do not repeat this text verbatim in a follow-up text message.`,
              };
            }
            return {
              text: `Synthesized voice saved to ${res.filePath} (${res.bytes} bytes, ${res.elapsedMs}ms).`,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.warn(`speak_voice failed: ${msg}`);
            return { text: msg, isError: true };
          }
        },
      },
      this.ctx,
    );

    logger.info(
      `Registered Fish TTS tool speak_voice (model=${this.client.model}, key=${this.client.hasApiKey ? "configured" : "missing"})`,
    );

    // Commands: /voice, /voice.search, /voice.set, /voice.mode, /voice.auto, /voice.status
    // Also gracefully dispatches space-separated `/voice status|mode|search|set|auto` so they are never spoken aloud!
    const cmd = this.ctx
      .command("voice [text:text]", "使用 Fish Audio 合成并发送一条语音")
      .action(async ({ session }, text) => {
        if (!session) return;
        const owner = isExplicitOwner(
          this.ctx.root.megrezAgentPolicy?.owners,
          session.platform,
          session.userId,
        );
        if (!owner && (ownerOnly || !this.config.allowNonOwnerCommand)) {
          return "语音功能仅限管理员（Owner）使用。";
        }
        const spoken = (text ?? "").trim();
        if (!spoken) {
          return "用法：/voice <要说的话>（或 /voice.status /voice.mode /voice.search /voice.set）";
        }

        // Dispatch space-separated subcommands cleanly instead of synthesizing them as TTS speech
        const subMatch = /^(status|mode|search|set|auto)(?:\s+([\s\S]*))?$/i.exec(spoken);
        if (subMatch) {
          const sub = subMatch[1]!.toLowerCase();
          const arg = (subMatch[2] ?? "").trim();
          return session.execute(`voice.${sub}${arg ? ` ${arg}` : ""}`);
        }

        const botCfg = resolveDefaultBot(this.ctx, session);
        if (!this.isBotAllowed(botCfg)) {
          return `当前 Bot（${botCfg?.name ?? "unknown"}）未启用语音合成。`;
        }
        const voice = this.resolveVoiceForBot(botCfg);
        if (!voice) {
          return "当前 Bot 尚未配置音色 reference_id，请先用 /voice.search 查找并用 /voice.set <id> 绑定。";
        }

        const cdKey = `${botCfg?.id ?? "bot"}:${session.channelId ?? "room"}`;
        if (!owner && nonOwnerCooldownMs > 0) {
          const last = this.roomCooldowns.get(cdKey) ?? 0;
          const remainMs = nonOwnerCooldownMs - (Date.now() - last);
          if (remainMs > 0) {
            return `语音冷却中，请 ${Math.ceil(remainMs / 1000)} 秒后再试。`;
          }
        }

        try {
          const res = await this.synthesizeAndSend({
            text: spoken,
            referenceId: voice.referenceId,
            speed: voice.speed,
            volume: voice.volume,
            platform: session.platform,
            channelId: session.channelId,
            userId: session.userId,
            isGroup: !session.isDirect,
            directBot: session.bot,
          });
          if (!owner && nonOwnerCooldownMs > 0) {
            this.roomCooldowns.set(cdKey, Date.now());
          }
          if (!res.delivered && res.filePath) {
            return `语音已保存至：${res.filePath} (${res.bytes} bytes, ${res.elapsedMs}ms)`;
          }
          return "";
        } catch (err) {
          return `语音合成失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });

    cmd
      .subcommand(".search <query:text>", "搜索 Fish Audio 社区音色库")
      .action(async ({ session }, query) => {
        if (!session) return;
        if (
          ownerOnly &&
          !isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, session.platform, session.userId)
        ) {
          return "语音功能仅限管理员（Owner）使用。";
        }
        const q = (query ?? "").trim();
        if (!q) return "用法：/voice.search <关键词>（例如：/voice.search 温柔女声）";
        try {
          const items = await this.client.searchVoices(q, 8);
          if (items.length === 0) {
            return `未找到与「${q}」匹配的 Fish Audio 音色。`;
          }
          const lines = [`Fish Audio 音色搜索「${q}」Top ${items.length}：`];
          for (const [idx, item] of items.entries()) {
            const langs = item.languages.length ? item.languages.join("/") : "-";
            lines.push(
              `${idx + 1}. ${item.title} [${langs}] (用过 ${item.taskCount} 次)\n   ID: ${item.id}`,
            );
          }
          lines.push("\n管理员切换音色：/voice.set <ID>");
          return lines.join("\n");
        } catch (err) {
          return `搜索失败：${err instanceof Error ? err.message : String(err)}`;
        }
      });

    cmd
      .subcommand(".set <referenceId:string>", "为当前 Bot 热切换 Fish Audio 音色（仅管理员）")
      .action(async ({ session }, referenceId) => {
        if (!session) return;
        if (!isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, session.platform, session.userId)) {
          return "仅管理员可切换音色。";
        }
        const id = (referenceId ?? "").trim();
        if (!id) return "用法：/voice.set <reference_id>";
        const botCfg = resolveDefaultBot(this.ctx, session);
        if (!botCfg) return "未找到当前 Bot。";

        const title = await this.client.getVoiceTitle(id);
        this.store.patchBot(botCfg.id, {
          referenceId: id,
          label: title,
        });
        return `已为 ${botCfg.name}(${botCfg.id}) 切换音色：${title ? `${title} ` : ""}(${id})`;
      });

    cmd
      .subcommand(".mode [mode:string]", "切换语音路由模式：off / manual / smart / always（仅管理员）")
      .action(({ session }, modeArg) => {
        if (!session) return;
        if (!isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, session.platform, session.userId)) {
          return "仅管理员可修改语音模式。";
        }
        const botCfg = resolveDefaultBot(this.ctx, session);
        if (!botCfg) return "未找到当前 Bot。";

        const current = this.resolveVoiceForBot(botCfg);
        const trimmed = (modeArg ?? "").trim();
        if (!trimmed) {
          return [
            `${botCfg.name}(${botCfg.id}) 当前语音模式：${current?.mode ?? defaultMode}`,
            "- smart（推荐）：调研/长文/代码强制文字，短闲聊与明确语音请求自动转语音",
            "- manual：仅明确要求发语音或工具主动调用时开口",
            "- always：非调研且 ≤220 字默认全转语音",
            "- off：关闭语音",
            "用法：/voice.mode <off|manual|smart|always>",
          ].join("\n");
        }
        const parsed = parseVoiceMode(trimmed);
        if (!parsed) {
          return "无效模式，请使用：/voice.mode off | manual | smart | always";
        }
        this.store.patchBot(botCfg.id, { mode: parsed, autoVoice: undefined });
        return `${botCfg.name}(${botCfg.id}) 语音模式已切换为：${parsed}`;
      });

    cmd
      .subcommand(".auto [mode:string]", "快捷切换语音模式（on=always / off=smart，仅管理员）")
      .action(({ session }, mode) => {
        if (!session) return;
        if (!isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, session.platform, session.userId)) {
          return "仅管理员可修改自动语音开关。";
        }
        const botCfg = resolveDefaultBot(this.ctx, session);
        if (!botCfg) return "未找到当前 Bot。";

        const current = this.resolveVoiceForBot(botCfg);
        const normalized = (mode ?? "").trim().toLowerCase();
        const nextMode: FishVoiceMode =
          normalized === "on" || normalized === "true" || normalized === "1"
            ? "always"
            : normalized === "off" || normalized === "false" || normalized === "0"
              ? "smart"
              : current?.mode === "always"
                ? "smart"
                : "always";

        this.store.patchBot(botCfg.id, { mode: nextMode, autoVoice: undefined });
        return `${botCfg.name}(${botCfg.id}) 语音模式已切换为：${nextMode}（可用 /voice.mode 精细切换）`;
      });

    cmd
      .subcommand(".status", "查看当前 Bot 的 Fish Audio TTS 状态")
      .action(({ session }) => {
        if (!session) return;
        if (
          ownerOnly &&
          !isExplicitOwner(this.ctx.root.megrezAgentPolicy?.owners, session.platform, session.userId)
        ) {
          return "语音功能仅限管理员（Owner）使用。";
        }
        const botCfg = resolveDefaultBot(this.ctx, session);
        const voice = this.resolveVoiceForBot(botCfg);
        const lines = [
          `Fish Audio TTS (${botCfg ? `${botCfg.name} · ${botCfg.id}` : "global"})`,
          `- 模型：${this.client.model}`,
          `- 权限：${ownerOnly ? "仅 Owner" : "全员（非 Owner 带冷却）"}`,
          `- API Key：${this.client.hasApiKey ? "已配置" : "未配置（请填 FISH_API_KEY 或 megrez.yml）"}`,
          `- 音色：${voice ? `${voice.label ? `${voice.label} ` : ""}(${voice.referenceId})` : "未绑定"}`,
          `- 语速/音量：speed=${voice?.speed ?? this.config.speed ?? 1.0} / volume=${voice?.volume ?? this.config.volume ?? 0}dB`,
          `- 路由模式：${voice?.mode ?? defaultMode}（短闲聊≤${smartMaxChars}字，语音比例=${Math.round(smartVoiceRatio * 100)}%，朗读上限=${maxChars}字）`,
        ];
        return lines.join("\n");
      });

    const configuredBots = Object.keys(this.config.voices ?? {});
    const detail = `model=${this.client.model} mode=${defaultMode} ownerOnly=${ownerOnly} key=${this.client.hasApiKey ? "ok" : "missing"} voices=[${configuredBots.join(",") || (this.config.defaultVoiceId ? "default" : "none")}]`;
    reporter?.ok(detail);
    logger.info(`FishTts ready (${detail})`);
  }
}

export const name = "fish-tts";

export const Config: SchemaType<FishTtsPluginConfig> = Schema.object({
  apiKey: Schema.string().description("Fish Audio API Key (or env FISH_API_KEY)"),
  baseUrl: Schema.string().default("https://api.fish.audio"),
  model: Schema.string().default("s3-pro-free"),
  defaultVoiceId: Schema.string(),
  voices: Schema.any(),
  bots: Schema.array(String),
  format: Schema.union(["mp3", "opus", "wav"]).default("mp3"),
  mp3Bitrate: Schema.union([64, 128, 192]).default(128),
  speed: Schema.number().default(1.0),
  volume: Schema.number().default(0),
  maxChars: Schema.number().default(220),
  mode: Schema.union(["off", "manual", "smart", "always"]).default("smart"),
  smartMaxChars: Schema.number().default(70),
  smartVoiceRatio: Schema.number().default(0.65),
  ownerOnly: Schema.boolean().default(true),
  nonOwnerCooldownSec: Schema.number().default(30),
  timeoutMs: Schema.number().default(60000),
  allowNonOwnerCommand: Schema.boolean().default(false),
  stateFile: Schema.string(),
}) as SchemaType<FishTtsPluginConfig>;

export function apply(
  ctx: Context,
  config: FishTtsPluginConfig = {},
): void {
  ctx.plugin(FishTtsService as unknown as Plugin.Object<Context, any>, config);
}

export * from "./client.js";
export * from "./router.js";
export * from "./store.js";
export * from "./types.js";
