import { fileURLToPath } from "node:url";

import {
  Adapter,
  Bot,
  h,
  Logger,
  MEGREZ_TURN_SINK,
  type StreamCapableBot,
  type TurnSink,
} from "@megrez/core";
import { Bot as GrammyBot, type Context as GrammyContext, InputFile } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { Context } from "cordis";
import type { Element, Fragment, Session, Universal } from "@megrez/core";

import { splitTelegramMessage } from "./format.js";
import { TelegramStreamResponder } from "./stream.js";

const logger = new Logger("megrez:telegram");
const CHANNEL_TYPE_TEXT = 0 as Universal.Channel.Type;
const CHANNEL_TYPE_DIRECT = 1 as Universal.Channel.Type;

export interface TelegramChannelOptions {
  token: string;
  defaultBot?: string;
  apiRoot?: string;
  proxyUrl?: string;
  allowedChatIds?: string[];
  allowedUserIds?: string[];
  groupPolicy?: "mention" | "always";
  streamEditIntervalMs?: number;
  showToolStatus?: boolean;
  onLog?: (msg: string) => void;
}

export interface TelegramBotProbeResult {
  id: string;
  username: string;
  firstName: string;
}

export async function probeTelegramBot(opts: {
  token: string;
  apiRoot?: string;
  proxyUrl?: string;
}): Promise<TelegramBotProbeResult> {
  const clientConfig = buildGrammyClientConfig(opts.apiRoot, opts.proxyUrl);
  const bot = new GrammyBot(opts.token, { client: clientConfig });
  const me = await bot.api.getMe();
  return {
    id: String(me.id),
    username: me.username ?? "",
    firstName: me.first_name,
  };
}

function buildGrammyClientConfig(apiRoot?: string, proxyUrl?: string) {
  const baseFetchConfig = proxyUrl
    ? { agent: new HttpsProxyAgent(proxyUrl) }
    : undefined;
  return {
    ...(apiRoot ? { apiRoot } : {}),
    ...(baseFetchConfig ? { baseFetchConfig } : {}),
  };
}

function parseTelegramChannelId(channelId: string): {
  chatId: string;
  threadId?: number;
} {
  const parts = channelId.split(":");
  const chatId = parts[0] ?? channelId;
  const threadRaw = parts[1] ? Number.parseInt(parts[1], 10) : NaN;
  return {
    chatId,
    ...(Number.isFinite(threadRaw) ? { threadId: threadRaw } : {}),
  };
}

function decodeDataUrl(src: string): { buffer: Buffer; mime: string } | null {
  const m = src.match(/^data:([^;]+);base64,(.+)$/s);
  if (!m) return null;
  return {
    mime: m[1]!,
    buffer: Buffer.from(m[2]!, "base64"),
  };
}

export class MegrezTelegramAdapter extends Adapter<any, MegrezTelegramBot> {
  override async connect(bot: MegrezTelegramBot): Promise<void> {
    await bot.connectGrammy();
  }

  override async disconnect(bot: MegrezTelegramBot): Promise<void> {
    await bot.disconnectGrammy();
  }
}

export class MegrezTelegramBot
  extends Bot<any, TelegramChannelOptions>
  implements StreamCapableBot
{
  static readonly inject = { optional: ["health"] };

  readonly grammy: GrammyBot;
  private readonly kctx: Context;
  private readonly allowedChats: Set<string> | null;
  private readonly allowedUsers: Set<string> | null;
  private botUsername = "";
  private pollingPromise: Promise<void> | null = null;
  private healthReporter?: { ok(detail?: string): void; error(detail: string): void };

  constructor(ctx: Context, config: TelegramChannelOptions) {
    super(ctx, config, "telegram");
    this.kctx = ctx;
    this.platform = "telegram";
    this.selfId = config.token.split(":")[0] ?? "telegram";
    this.user = { id: this.selfId, name: "Telegram Bot" };
    this.allowedChats = config.allowedChatIds?.length
      ? new Set(config.allowedChatIds)
      : null;
    this.allowedUsers = config.allowedUserIds?.length
      ? new Set(config.allowedUserIds)
      : null;

    this.grammy = new GrammyBot(config.token, {
      client: buildGrammyClientConfig(config.apiRoot, config.proxyUrl),
    });

    ctx.plugin(MegrezTelegramAdapter as any, this);
  }

  [MEGREZ_TURN_SINK](session: Session): TurnSink {
    this.assertConnected();
    const { chatId, threadId } = parseTelegramChannelId(session.channelId ?? "");
    const replyToId = session.messageId
      ? Number.parseInt(session.messageId, 10)
      : NaN;
    const responder = new TelegramStreamResponder({
      api: this.grammy.api,
      chatId,
      ...(Number.isFinite(replyToId) ? { replyToMessageId: replyToId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      editIntervalMs: this.config.streamEditIntervalMs ?? 700,
      showToolStatus: this.config.showToolStatus !== false,
      onLog: this.config.onLog,
      assertConnected: () => this.assertConnected(),
    });

    return {
      onTextDelta: (delta) => responder.appendText(delta),
      onToolCall: (ev) => responder.onToolCall(ev.name),
      onToolResult: (ev) => responder.onToolResult(ev.name),
      onHandoffStart: () => responder.onToolCall("handoff"),
      onHandoffEnd: () => responder.onToolResult("handoff"),
      onJobStarted: (ev) => responder.onToolCall(`job:${ev.job.id}`),
      onJobFinished: (ev) => responder.onToolResult(`job:${ev.job.id}`),
      onError: (msg) => {
        void responder.sendError(msg);
      },
      finish: async (finalText) => await responder.finish(finalText),
      abort: async (reason) => {
        if (reason) await responder.sendError(reason);
      },
    };
  }

  async connectGrammy(): Promise<void> {
    this.healthReporter = this.kctx.health?.claim("channel:telegram", this.kctx);

    try {
      const me = await this.grammy.api.getMe();
      this.selfId = String(me.id);
      this.botUsername = me.username ?? "";
      this.user = {
        id: this.selfId,
        name: this.botUsername || me.first_name,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.healthReporter?.error(`getMe failed: ${msg}`);
      throw err;
    }

    this.grammy.on("message", async (gctx) => {
      await this.handleGrammyMessage(gctx);
    });

    this.grammy.catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.offline();
      logger.error(`[telegram] polling error: ${msg}`);
      this.healthReporter?.error(msg);
    });

    this.pollingPromise = this.grammy.start({
      drop_pending_updates: true,
      onStart: () => {
        this.online();
        this.healthReporter?.ok(`connected as @${this.botUsername} (${this.selfId})`);
        logger.info(`[telegram] connected as @${this.botUsername} (${this.selfId})`);
      },
    });
  }

  async disconnectGrammy(): Promise<void> {
    await this.grammy.stop().catch(() => undefined);
    await this.pollingPromise?.catch(() => undefined);
    this.pollingPromise = null;
    this.offline();
  }

  private async handleGrammyMessage(gctx: GrammyContext): Promise<void> {
    const msg = gctx.message;
    if (!msg) return;

    const chatId = String(msg.chat.id);
    const threadId = msg.message_thread_id;
    const channelId =
      threadId !== undefined ? `${chatId}:${threadId}` : chatId;
    const userId = msg.from ? String(msg.from.id) : "";
    if (!userId || userId === this.selfId) return;

    if (
      this.allowedChats &&
      !this.allowedChats.has(chatId) &&
      !this.allowedChats.has(channelId)
    ) {
      return;
    }
    if (this.allowedUsers && !this.allowedUsers.has(userId)) {
      return;
    }

    const isPrivate = msg.chat.type === "private";
    const elements: Element[] = [];
    let rawText = msg.text ?? msg.caption ?? "";

    if (this.botUsername && rawText) {
      const mentionRe = new RegExp(`@${this.botUsername}\\b`, "ig");
      if (mentionRe.test(rawText)) {
        elements.push(h.at(this.selfId));
        rawText = rawText.replace(mentionRe, "").trim();
      }
    }

    if (rawText) {
      elements.push(h.text(rawText));
    }

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1]!;
      try {
        const file = await this.grammy.api.getFile(largest.file_id);
        if (file.file_path) {
          const apiRoot = (
            this.config.apiRoot ?? "https://api.telegram.org"
          ).replace(/\/$/, "");
          const fileUrl = `${apiRoot}/file/bot${this.config.token}/${file.file_path}`;
          const res = await this.kctx.http("GET", fileUrl, {
            responseType: "arraybuffer",
            timeout: 20_000,
          } as Parameters<typeof this.kctx.http>[2]);
          const buf = Buffer.from(res.data as ArrayBuffer);
          elements.push(h.image(buf, "image/jpeg"));
        }
      } catch (err) {
        logger.warn(`[telegram] photo download failed: ${String(err)}`);
      }
    }

    if (elements.length === 0) return;

    let quote: Universal.Message | undefined;
    const replied = msg.reply_to_message;
    if (replied) {
      const qText = replied.text ?? replied.caption ?? "";
      quote = {
        id: String(replied.message_id),
        content: qText,
        elements: qText ? [h.text(qText)] : [],
        user: replied.from
          ? {
              id: String(replied.from.id),
              name: replied.from.username ?? replied.from.first_name,
            }
          : undefined,
      };
    }

    const userName =
      msg.from?.username ??
      [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") ??
      userId;

    const session = this.session({
      type: "message",
      timestamp: msg.date * 1000,
      channel: {
        id: channelId,
        type: isPrivate ? CHANNEL_TYPE_DIRECT : CHANNEL_TYPE_TEXT,
      },
      ...(!isPrivate ? { guild: { id: chatId } } : {}),
      user: {
        id: userId,
        name: userName,
        nick: userName,
      },
      message: {
        id: String(msg.message_id),
        elements,
        content: elements.map((e) => e.toString()).join(""),
        ...(quote ? { quote } : {}),
      },
    });
    if (this.config.defaultBot?.trim()) {
      session.megrezDefaultBot = this.config.defaultBot.trim();
    }
    session.megrezGroupPolicy = this.config.groupPolicy ?? "mention";
    if (threadId !== undefined) {
      session.threadId = String(threadId);
    }

    this.dispatch(session);
  }

  override async sendMessage(
    channelId: string,
    content: Fragment,
  ): Promise<string[]> {
    this.assertConnected();
    const elements = h.normalize(content);
    if (elements.length === 0) return [];

    const { chatId, threadId } = parseTelegramChannelId(channelId);
    const threadOpts =
      threadId !== undefined ? { message_thread_id: threadId } : {};
    const sentIds: string[] = [];

    const textBuf: string[] = [];
    const flushText = async () => {
      const text = textBuf.join("").trim();
      textBuf.length = 0;
      if (!text) return;
      for (const chunk of splitTelegramMessage(text)) {
        const sent = await this.grammy.api.sendMessage(chatId, chunk, threadOpts);
        sentIds.push(String(sent.message_id));
      }
    };

    const walk = async (nodes: Element[]) => {
      for (const el of nodes) {
        if (!el) continue;
        if (el.type === "text") {
          textBuf.push(String(el.attrs?.content ?? ""));
        } else if (el.type === "br") {
          textBuf.push("\n");
        } else if (el.type === "p") {
          await walk(el.children ?? []);
          textBuf.push("\n");
        } else if (el.type === "img" || el.type === "image") {
          await flushText();
          const src = String(el.attrs?.src ?? "");
          if (!src) continue;
          const decoded = decodeDataUrl(src);
          const photo = decoded
            ? new InputFile(decoded.buffer, "image.png")
            : src;
          const sent = await this.grammy.api.sendPhoto(chatId, photo, threadOpts);
          sentIds.push(String(sent.message_id));
        } else if (el.type === "video") {
          await flushText();
          const src = String(el.attrs?.src ?? "");
          if (!src) continue;
          const decoded = decodeDataUrl(src);
          const video = decoded
            ? new InputFile(decoded.buffer, "video.mp4")
            : src;
          const sent = await this.grammy.api.sendVideo(chatId, video, threadOpts);
          sentIds.push(String(sent.message_id));
        } else if (el.type === "audio") {
          await flushText();
          const src = String(el.attrs?.src ?? "");
          if (!src) continue;
          const decoded = decodeDataUrl(src);
          const audio = decoded
            ? new InputFile(decoded.buffer, "voice.mp3")
            : src.startsWith("file://")
              ? new InputFile(fileURLToPath(src))
              : src.startsWith("/")
                ? new InputFile(src)
                : src;
          const sent = await this.grammy.api.sendVoice(chatId, audio, threadOpts);
          sentIds.push(String(sent.message_id));
        } else if (el.type === "figure" || el.type === "message") {
          await flushText();
          await walk(el.children ?? []);
          await flushText();
        } else if (el.children?.length) {
          await walk(el.children);
        }
      }
    };

    await walk(elements);
    await flushText();
    return sentIds;
  }
}
