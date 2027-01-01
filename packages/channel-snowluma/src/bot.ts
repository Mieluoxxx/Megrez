import {
  Bot,
  h,
  Logger,
  type ChannelGroupSnapshot,
  type MegrezChannelAdapter,
} from "@megrez/core";
import type {
  MessageSegment,
  OneBotBotStatusEvent,
  OneBotMessageEvent,
  OneBotNoticeEvent,
  OneBotRequestEvent,
  SnowLumaApiClient,
  SnowLumaWebSocketClient,
} from "@snowluma/sdk";
import { localFile, type SnowLumaReverseWebSocketSession } from "@snowluma/sdk/node";
import type { Context } from "cordis";
import type { Fragment, Session, Universal } from "@megrez/core";

import {
  calcTypingDelayMs,
  chunkText,
  coerceSegments,
  elementsToSnowLumaPayload,
  segmentsToKoishiElements,
  splitNaturalBubbles,
} from "./segments.js";

const logger = new Logger("snowluma");
const CHANNEL_TYPE_TEXT = 0 as Universal.Channel.Type;
const CHANNEL_TYPE_DIRECT = 1 as Universal.Channel.Type;
const QQ_MANAGER_UIN = "2854196310";

export interface SnowLumaBotOptions {
  selfId?: string;
  /** Default Megrez Bot name/id for this QQ account (e.g. "assistant") */
  defaultBot?: string;
  groupPolicy?: "mention" | "always";
  /** Per-group Megrez Bot routing override (`{ "<groupId>": "assistant" }`) */
  groupBots?: Record<string, string>;
  allowedGroups?: string[];
  allowedPrivateUsers?: string[];
  /** Ignore QQ automatic replies (`event.auto_reply === true`), default true */
  ignoreAutoReply?: boolean;
  /** Strip Markdown formatting when sending to QQ (default true) */
  stripMarkdown?: boolean;
  /** Max characters per QQ message chunk (default 1500) */
  maxChunkChars?: number;
  /** Split short/medium casual text replies into natural QQ bubbles with typing delay (default true) */
  segmentedReply?: boolean;
  /** Max reply length eligible for segmented multi-bubble splitting (default 240) */
  segmentMaxChars?: number;
  /** Strip trailing '。' on split casual bubbles (default true) */
  stripTrailingPeriod?: boolean;
  /** Pure-text group replies longer than this auto-collapse into a QQ merged forward card (default 400; 0 disables) */
  forwardThreshold?: number;
  /** Quote the user's message on the first reply bubble in group chat (default true) */
  quoteReply?: boolean;
  /** Optional QQ emoji_id to react with immediately when triggered (e.g. "76"); false/empty disables */
  ackEmoji?: string | false;
  /** Optional QQ emoji_id override when the message is from an Owner (e.g. "66"); falls back to ackEmoji; false disables for Owner */
  ownerAckEmoji?: string | false;
  /** Playfully poke back when poked in QQ (default true, 15s cooldown) */
  pokeBack?: boolean;
  /** Auto-approve incoming friend requests (default false) */
  autoApproveFriend?: boolean;
  /** Auto-approve incoming group invites/requests (default false) */
  autoApproveGroup?: boolean;
}

export type SnowLumaLiveClient =
  | SnowLumaWebSocketClient
  | SnowLumaReverseWebSocketSession;

function parseChannelTarget(channelId: string): {
  isPrivate: boolean;
  targetId: number;
} {
  if (channelId.startsWith("private:")) {
    return {
      isPrivate: true,
      targetId: Number.parseInt(channelId.slice("private:".length), 10),
    };
  }
  return {
    isPrivate: false,
    targetId: Number.parseInt(channelId, 10),
  };
}

function normalizeSegmentsFromEvent(event: OneBotMessageEvent): MessageSegment[] {
  return coerceSegments(event.message, event.raw_message);
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * Standard Koishi v4 / Satori `Bot` backed by SnowLuma's native `@snowluma/sdk` client
 * (supporting both Forward WebSocket and Reverse WebSocket sessions, chunked local media
 * stream uploads, merged forwards, quote resolution, reactions, pokes, and history).
 */
export class SnowLumaBot
  extends Bot<any, SnowLumaBotOptions>
  implements MegrezChannelAdapter
{
  readonly client: SnowLumaLiveClient;
  private readonly allowedGroups: Set<string> | null;
  private readonly allowedPrivateUsers: Set<string> | null;
  private readonly unsubs: Array<() => void> = [];
  private readonly quoteCache = new Map<
    string,
    { quote: Universal.Message; exp: number }
  >();
  private readonly pokeCooldowns = new Map<string, number>();

  constructor(
    ctx: Context,
    client: SnowLumaLiveClient,
    options: SnowLumaBotOptions = {},
  ) {
    super(ctx, options, "qq");
    this.platform = "qq";
    this.client = client;
    this.selfId = options.selfId || "";
    this.user = {
      id: this.selfId,
      name: "SnowLuma QQ",
    };

    this.allowedGroups = options.allowedGroups?.length
      ? new Set(options.allowedGroups.map(String))
      : null;
    this.allowedPrivateUsers = options.allowedPrivateUsers?.length
      ? new Set(options.allowedPrivateUsers.map(String))
      : null;

    this.bindEvents();
  }

  get api(): SnowLumaApiClient {
    return this.client;
  }

  /** Implements `MegrezChannelAdapter.listChannelGroups` for `pnpm cli teams` discovery. */
  async listChannelGroups(): Promise<ChannelGroupSnapshot[]> {
    this.assertConnected();
    const groups = await this.client.getGroupList();
    return (groups ?? [])
      .map((g) => {
        const gid = String(g.group_id ?? "").trim();
        if (!gid) return null;
        return {
          id: gid,
          name: String(g.group_name ?? gid),
          memberCount: typeof g.member_count === "number" ? g.member_count : null,
          defaultBotRef: this.config.groupBots?.[gid] ?? this.config.defaultBot ?? null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  /** Implements `MegrezChannelAdapter.onTurnTrigger`: lightweight emoji ack reaction when triggered. */
  async onTurnTrigger(session: unknown): Promise<void> {
    const s = session as {
      messageId?: string;
      platform?: string;
      userId?: string;
      selfId?: string;
      verifiedOwner?: boolean;
      isDirect?: boolean;
    } | null;
    if (!s?.messageId || s.isDirect) return;
    const senderIsOwner = s.verifiedOwner === true;
    const emoji =
      senderIsOwner && this.config.ownerAckEmoji !== undefined
        ? this.config.ownerAckEmoji
        : this.config.ackEmoji;
    await this.sendAckReaction(s.messageId, emoji);
  }

  /** Optional lightweight emoji ack reaction invoked when a QQ turn starts. */
  async sendAckReaction(
    messageId: string,
    emojiOverride?: string | false,
  ): Promise<void> {
    const emoji =
      emojiOverride !== undefined ? emojiOverride : this.config.ackEmoji;
    if (!emoji || typeof emoji !== "string" || !emoji.trim()) return;
    this.assertConnected();
    const mid = Number.parseInt(messageId, 10);
    if (!Number.isFinite(mid) || mid === 0) return;
    await this.client.setMsgEmojiLike(mid, emoji.trim(), true).catch(() => undefined);
  }

  private async expandForwardPreview(
    forwardId: string,
  ): Promise<{ text: string; elements: ReturnType<typeof h.image>[] }> {
    try {
      const res = await this.client.getForwardMessage({ id: forwardId });
      const msgs = Array.isArray(res?.messages) ? res.messages : [];
      if (msgs.length === 0) return { text: "", elements: [] };
      const lines: string[] = [];
      const imgEls: ReturnType<typeof h.image>[] = [];
      for (const raw of msgs.slice(0, 15)) {
        const m = asObj(raw);
        const segs = coerceSegments(m.message ?? m.content, m.raw_message);
        const parsed = segmentsToKoishiElements(segs);
        for (const el of parsed.elements) {
          if (el.type === "img" && imgEls.length < 4) imgEls.push(el);
        }
        const sender = asObj(m.sender);
        const who = String(
          sender.card || sender.nickname || m.nickname || m.user_id || "?",
        );
        lines.push(`${who}: ${parsed.plainText || "(media)"}`);
      }
      if (msgs.length > 15) {
        lines.push(`...(${msgs.length - 15} more messages)`);
      }
      return { text: lines.join("\n"), elements: imgEls };
    } catch {
      return { text: "", elements: [] };
    }
  }

  async syncLoginInfo(): Promise<{ userId: string; nickname: string } | null> {
    try {
      const info = await this.client.getLoginInfo();
      if (info?.user_id) {
        this.selfId = String(info.user_id);
        this.user = {
          id: this.selfId,
          name: info.nickname || `QQ(${this.selfId})`,
        };
        return { userId: this.selfId, nickname: this.user.name ?? this.selfId };
      }
    } catch (err) {
      logger.warn(
        `getLoginInfo failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  private bindEvents(): void {
    this.unsubs.push(
      this.client.onMessage((event) => {
        void this.handleMessageEvent(event).catch((err) => {
          logger.error("Failed handling SnowLuma message event:", err);
        });
      }),
      this.client.onNotice((event) => {
        void this.handleNoticeEvent(event).catch((err) => {
          logger.error("Failed handling SnowLuma notice event:", err);
        });
      }),
      this.client.onRequest((event) => {
        void this.handleRequestEvent(event).catch((err) => {
          logger.error("Failed handling SnowLuma request event:", err);
        });
      }),
      this.client.onBotStatus((event) => {
        this.handleBotStatusEvent(event);
      }),
    );
  }

  override async dispose(): Promise<void> {
    for (const off of this.unsubs) {
      try {
        off();
      } catch {
        // ignore
      }
    }
    this.unsubs.length = 0;
    this.offline();
    await super.dispose();
  }

  private handleBotStatusEvent(event: OneBotBotStatusEvent): void {
    const sub = String(event.sub_type ?? "").toLowerCase();
    if (event.user_id && !this.selfId) {
      this.selfId = String(event.user_id);
    }
    if (sub === "online") {
      this.online();
      logger.info(`QQ account ${this.selfId} online`);
    } else if (sub === "offline" || sub === "kick") {
      this.offline();
      logger.warn(`QQ account ${this.selfId} went ${sub}`);
    }
  }

  private async resolveQuote(replyId: string): Promise<Universal.Message | undefined> {
    const now = Date.now();
    const cachedQuote = this.quoteCache.get(replyId);
    if (cachedQuote && cachedQuote.exp > now) {
      return cachedQuote.quote;
    }
    const qNum = Number.parseInt(replyId, 10);
    if (!Number.isFinite(qNum)) return undefined;
    try {
      const qMsg = await this.client.getMessage(qNum);
      const qSegs = coerceSegments(qMsg.message, qMsg.raw_message);
      const qParsed = segmentsToKoishiElements(qSegs);
      const qSender = asObj(qMsg.sender);
      let qContent = qParsed.plainText || String(qMsg.raw_message ?? "");
      const qElements = [...qParsed.elements];

        const fwdSeg = qSegs.find(
        (s) => s.type === "forward" && (s.data as { id?: unknown })?.id,
      );
      if (fwdSeg) {
        const fid = String((fwdSeg.data as { id?: unknown }).id ?? "");
        if (fid) {
          const expanded = await this.expandForwardPreview(fid);
          if (expanded.text) {
            qContent = `[Merged Forward (${fid})]\n${expanded.text}`;
          }
          if (expanded.elements.length > 0) {
            qElements.push(...expanded.elements);
          }
        }
      }

      const resolvedQuote: Universal.Message = {
        id: replyId,
        content: qContent,
        elements: qElements,
        user: {
          id: String(qSender.user_id ?? ""),
          name: String(
            qSender.card || qSender.nickname || qSender.user_id || "",
          ),
        },
      };
      if (this.quoteCache.size >= 256) {
        const oldest = this.quoteCache.keys().next().value;
        if (oldest !== undefined) this.quoteCache.delete(oldest);
      }
      this.quoteCache.set(replyId, {
        quote: resolvedQuote,
        exp: now + 2 * 60_000,
      });
      return resolvedQuote;
    } catch {
      return { id: replyId, content: "" };
    }
  }

  private async handleMessageEvent(event: OneBotMessageEvent): Promise<void> {
    if (!this.isConnected) return;
    // Ignore echoed self messages
    if (event.post_type === "message_sent") return;
    const accountId = event.self_id ? String(event.self_id) : this.selfId;
    if (accountId) {
      if (!this.selfId) {
        this.selfId = accountId;
        this.user = { ...this.user, id: accountId };
      }
      if (String(event.user_id) === accountId) return;
    }

    // Filter QQ auto-replies to prevent infinite loops
    if (
      this.config.ignoreAutoReply !== false &&
      (event as { auto_reply?: boolean }).auto_reply === true
    ) {
      return;
    }

    const isGroup = event.message_type === "group";
    const userId = String(event.user_id);
    // Filter QQ Manager system bot (QQ管家) to prevent noise/loops
    if (userId === QQ_MANAGER_UIN) return;
    const groupId = isGroup ? String(event.group_id ?? "") : "";

    if (isGroup && this.allowedGroups && !this.allowedGroups.has(groupId)) {
      return;
    }
    if (!isGroup && this.allowedPrivateUsers && !this.allowedPrivateUsers.has(userId)) {
      return;
    }

    const segments = normalizeSegmentsFromEvent(event);
    const { elements, replyId, plainText } = segmentsToKoishiElements(segments);
    const senderName = String(
      event.sender?.card || event.sender?.nickname || userId,
    );
    const quote = replyId ? await this.resolveQuote(replyId) : undefined;

    const channelId = isGroup ? groupId : `private:${userId}`;

    const session = this.session({
      type: "message",
      timestamp: (event.time ? event.time * 1000 : Date.now()),
      selfId: accountId,
      channel: {
        id: channelId,
        type: isGroup ? CHANNEL_TYPE_TEXT : CHANNEL_TYPE_DIRECT,
      },
      ...(isGroup ? { guild: { id: groupId } } : {}),
      user: {
        id: userId,
        name: senderName,
        nick: event.sender?.card || undefined,
      },
      member: isGroup
        ? {
            nick: event.sender?.card || undefined,
            roles: event.sender?.role ? [{ id: String(event.sender.role) }] : undefined,
          }
        : undefined,
      message: {
        id: String(event.message_id ?? Date.now()),
        content: plainText || String(event.raw_message ?? ""),
        elements,
        ...(quote ? { quote } : {}),
      },
    });

    const routedBot =
      (isGroup ? this.config.groupBots?.[groupId] : undefined) ??
      this.config.defaultBot;
    if (routedBot) session.megrezDefaultBot = routedBot;
    session.megrezGroupPolicy = this.config.groupPolicy ?? "mention";

    this.dispatch(session);
  }

  private async handleNoticeEvent(event: OneBotNoticeEvent): Promise<void> {
    if (!this.isConnected) return;
    const raw = event as Record<string, unknown>;
    const accountId = raw.self_id ? String(raw.self_id) : this.selfId;
    const noticeType = String(raw.notice_type ?? "");
    const subType = String(raw.sub_type ?? "");
    const groupId = raw.group_id ? String(raw.group_id) : "";
    const userId = raw.user_id ? String(raw.user_id) : "";
    const ts = typeof raw.time === "number" ? raw.time * 1000 : Date.now();

    if (noticeType === "group_increase" && groupId) {
      this.dispatch(
        this.session({
          type: "guild-member-added",
          timestamp: ts,
          selfId: accountId,
          guild: { id: groupId },
          channel: { id: groupId, type: CHANNEL_TYPE_TEXT },
          user: { id: userId },
        }),
      );
    } else if (noticeType === "group_decrease" && groupId) {
      this.dispatch(
        this.session({
          type: "guild-member-deleted",
          timestamp: ts,
          selfId: accountId,
          guild: { id: groupId },
          channel: { id: groupId, type: CHANNEL_TYPE_TEXT },
          user: { id: userId },
        }),
      );
    } else if (
      (noticeType === "group_recall" || noticeType === "friend_recall") &&
      raw.message_id
    ) {
      const isGroup = noticeType === "group_recall";
      this.dispatch(
        this.session({
          type: "message-deleted",
          timestamp: ts,
          selfId: accountId,
          ...(isGroup ? { guild: { id: groupId } } : {}),
          channel: {
            id: isGroup ? groupId : `private:${userId}`,
            type: isGroup ? CHANNEL_TYPE_TEXT : CHANNEL_TYPE_DIRECT,
          },
          user: { id: userId },
          message: { id: String(raw.message_id) },
        }),
      );
    } else if (noticeType === "notify" && subType === "poke") {
      (this.ctx as unknown as { emit(e: string, ...a: unknown[]): void }).emit(
        "snowluma/poke",
        event,
        this,
      );
      // Playfully poke back when someone pokes this QQ account (with 15s cooldown to prevent poke loops)
      const targetId = String(raw.target_id ?? "");
      if (
        this.config.pokeBack !== false &&
        this.selfId &&
        targetId === this.selfId &&
        userId &&
        userId !== this.selfId
      ) {
        const isGrp = Boolean(groupId);
        if (isGrp && this.allowedGroups && !this.allowedGroups.has(groupId)) return;
        if (!isGrp && this.allowedPrivateUsers && !this.allowedPrivateUsers.has(userId)) {
          return;
        }
        const cdKey = isGrp ? `g:${groupId}` : `p:${userId}`;
        const now = Date.now();
        if ((this.pokeCooldowns.get(cdKey) ?? 0) <= now) {
          if (this.pokeCooldowns.size >= 512) {
            const oldest = this.pokeCooldowns.keys().next().value;
            if (oldest !== undefined) this.pokeCooldowns.delete(oldest);
          }
          this.pokeCooldowns.set(cdKey, now + 15_000);
          const uidNum = Number.parseInt(userId, 10);
          const gidNum = Number.parseInt(groupId, 10);
          if (isGrp && Number.isFinite(gidNum) && Number.isFinite(uidNum)) {
            await this.client.groupPoke(gidNum, uidNum).catch(() => undefined);
          } else if (!isGrp && Number.isFinite(uidNum)) {
            await this.client.friendPoke(uidNum).catch(() => undefined);
          }
        }
      }
    } else if (noticeType === "group_msg_emoji_like") {
      const isAdd = raw.is_add !== false;
      this.dispatch(
        this.session({
          type: isAdd ? "reaction-added" : "reaction-removed",
          timestamp: ts,
          selfId: accountId,
          ...(groupId ? { guild: { id: groupId } } : {}),
          channel: { id: groupId || `private:${userId}`, type: CHANNEL_TYPE_TEXT },
          user: { id: userId },
          message: { id: String(raw.message_id ?? "") },
        }),
      );
    }
  }

  private async handleRequestEvent(event: OneBotRequestEvent): Promise<void> {
    if (!this.isConnected) return;
    const raw = event as Record<string, unknown>;
    const accountId = raw.self_id ? String(raw.self_id) : this.selfId;
    const reqType = String(raw.request_type ?? "");
    const flag = String(raw.flag ?? "");
    const userId = String(raw.user_id ?? "");
    const groupId = raw.group_id ? String(raw.group_id) : "";
    const comment = String(raw.comment ?? "");
    const ts = typeof raw.time === "number" ? raw.time * 1000 : Date.now();

    if (reqType === "friend") {
      if (this.config.autoApproveFriend && flag) {
        await this.client.setFriendAddRequest(flag, true).catch(() => undefined);
      }
      this.dispatch(
        this.session({
          type: "friend-request",
          timestamp: ts,
          selfId: accountId,
          user: { id: userId },
          message: { id: flag, content: comment },
        }),
      );
    } else if (reqType === "group") {
      const sub = String(raw.sub_type ?? "add");
      if (this.config.autoApproveGroup && flag) {
        await this.client
          .setGroupAddRequest(flag, {
            subType: sub === "invite" ? "invite" : "add",
            approve: true,
          })
          .catch(() => undefined);
      }
      this.dispatch(
        this.session({
          type: sub === "invite" ? "guild-request" : "guild-member-request",
          timestamp: ts,
          selfId: accountId,
          guild: { id: groupId },
          user: { id: userId },
          message: { id: `${sub}:${flag}`, content: comment },
        }),
      );
    }
  }

  // ── Standard Koishi / Satori Outbound Universal API ──

  override async sendMessage(
    channelId: string,
    content: Fragment,
    _referrer?: string,
    options?: Universal.SendOptions,
  ): Promise<string[]> {
    this.assertConnected();
    const { isPrivate, targetId } = parseChannelTarget(channelId);
    if (!Number.isFinite(targetId)) {
      throw new Error(`Invalid SnowLuma QQ channelId "${channelId}"`);
    }

    const elements = h.normalize(content);
    const payload = elementsToSnowLumaPayload(elements, {
      stripMarkdown: this.config.stripMarkdown !== false,
    });
    const sentIds: string[] = [];

    // 1. Merged forward message (`<figure>`)
    if (payload.forwardNodes?.length) {
      const res = isPrivate
        ? await this.client.sendPrivateForwardMessage(
            targetId,
            payload.forwardNodes as unknown as MessageSegment[],
          )
        : await this.client.sendGroupForwardMessage(
            targetId,
            payload.forwardNodes as unknown as MessageSegment[],
          );
      if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
      return sentIds;
    }

    // 2. Regular segments:
    //    - Auto-collapse very long group pure-text replies into a merged forward card (`forwardThreshold`)
    //    - Natural segmented multi-bubble reply with human typing delay for short/medium replies (`segmentedReply`)
    //    - Quote-reply on the first bubble in group chat (`quoteReply`)
    const maxChars = this.config.maxChunkChars ?? 1500;
    const forwardThreshold = this.config.forwardThreshold ?? 400;
    const quoteMsgId =
      !isPrivate && this.config.quoteReply !== false
        ? options?.session?.messageId
        : undefined;

    if (payload.segments.length > 0) {
      const isPureText = payload.segments.every((s) => s.type === "text");
      if (isPureText) {
        const joined = payload.segments
          .map((s) => String((s.data as { text?: string }).text ?? ""))
          .join("")
          .trim();
        if (joined) {
          // 2a. Auto merged forward collapse for long group replies (prevents flooding group chat)
          if (!isPrivate && forwardThreshold > 0 && joined.length > forwardThreshold) {
            const chunks = chunkText(joined, 900);
            const nodes = chunks.map((chunk) => ({
              type: "node" as const,
              data: {
                name: this.user?.name || "Megrez",
                uin: this.selfId || "10000",
                content: [{ type: "text", data: { text: chunk } }] as MessageSegment[],
              },
            }));
            const res = await this.client.sendGroupForwardMessage(
              targetId,
              nodes as unknown as MessageSegment[],
            );
            if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
          } else {
            // 2b. Natural multi-bubble segmentation for short/medium replies, else chunked send
            const skipSegment = Boolean(
              (options as { noSegment?: boolean } | undefined)?.noSegment,
            );
            const bubbles =
              !skipSegment && this.config.segmentedReply !== false
                ? splitNaturalBubbles(joined, {
                    maxCharsForSplit: this.config.segmentMaxChars ?? 240,
                    stripTrailingPeriod: this.config.stripTrailingPeriod !== false,
                  })
                : chunkText(joined, maxChars);
            const finalBubbles =
              bubbles.length === 1 && bubbles[0]!.length > maxChars
                ? chunkText(bubbles[0]!, maxChars)
                : bubbles;

            for (let i = 0; i < finalBubbles.length; i++) {
              const bubble = finalBubbles[i]?.trim();
              if (!bubble) continue;
              if (i > 0) {
                await new Promise((r) => setTimeout(r, calcTypingDelayMs(bubble)));
              }
              const segs: MessageSegment[] = [];
              if (i === 0 && quoteMsgId) {
                segs.push({ type: "reply", data: { id: String(quoteMsgId) } });
              }
              segs.push({ type: "text", data: { text: bubble } });
              const res = isPrivate
                ? await this.client.sendPrivateMessage(targetId, segs)
                : await this.client.sendGroupMessage(targetId, segs);
              if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
            }
          }
        }
      } else {
        // Guard against header-only empty sends (e.g. only reply/at without payload)
        const hasPayload = payload.segments.some(
          (s) =>
            s.type !== "reply" &&
            s.type !== "at" &&
            (s.type !== "text" ||
              Boolean(String((s.data as { text?: string }).text ?? "").trim())),
        );
        if (hasPayload) {
          const res = isPrivate
            ? await this.client.sendPrivateMessage(targetId, payload.segments)
            : await this.client.sendGroupMessage(targetId, payload.segments);
          if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
        }
      }
    }

    // 3. Local media uploaded via SnowLuma's native chunked Stream Upload (`localFile()`)
    for (const item of payload.localMedia) {
      const src = await localFile(item.path);
      if (item.kind === "image") {
        const res = isPrivate
          ? await this.client.sendPrivateImage(targetId, src)
          : await this.client.sendGroupImage(targetId, src);
        if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
      } else if (item.kind === "video") {
        const res = isPrivate
          ? await this.client.sendPrivateVideo(targetId, src)
          : await this.client.sendGroupVideo(targetId, src);
        if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
      } else if (item.kind === "record") {
        const res = isPrivate
          ? await this.client.sendPrivateRecord(targetId, src)
          : await this.client.sendGroupRecord(targetId, src);
        if (res?.message_id !== undefined) sentIds.push(String(res.message_id));
      } else if (item.kind === "file") {
        const res = isPrivate
          ? await this.client.sendPrivateFile(targetId, src, { name: item.name })
          : await this.client.sendGroupFile(targetId, src, { name: item.name });
        if (res?.file_id) sentIds.push(String(res.file_id));
      }
    }

    return sentIds;
  }

  override async sendPrivateMessage(
    userId: string,
    content: Fragment,
  ): Promise<string[]> {
    return this.sendMessage(`private:${userId}`, content);
  }

  override async deleteMessage(
    _channelId: string,
    messageId: string,
  ): Promise<void> {
    this.assertConnected();
    const id = Number.parseInt(messageId, 10);
    if (Number.isFinite(id)) {
      await this.client.deleteMessage(id);
    }
  }

  override async getMessage(
    _channelId: string,
    messageId: string,
  ): Promise<Universal.Message> {
    this.assertConnected();
    const id = Number.parseInt(messageId, 10);
    const res = await this.client.getMessage(id);
    const segs = coerceSegments(res.message, res.raw_message);
    const parsed = segmentsToKoishiElements(segs);
    const sender = asObj(res.sender);
    const timeSec = typeof res.time === "number" ? res.time : undefined;
    return {
      id: String(res.message_id ?? messageId),
      content: parsed.plainText || String(res.raw_message ?? ""),
      elements: parsed.elements,
      timestamp: timeSec ? timeSec * 1000 : undefined,
      user: {
        id: String(sender.user_id ?? ""),
        name: String(sender.card || sender.nickname || ""),
      },
    };
  }

  override async getGuild(guildId: string): Promise<Universal.Guild> {
    this.assertConnected();
    const info = await this.client.getGroupInfo(Number.parseInt(guildId, 10));
    return {
      id: String(info.group_id ?? guildId),
      name: String(info.group_name ?? guildId),
    };
  }

  override async getGuildList(): Promise<Universal.List<Universal.Guild>> {
    this.assertConnected();
    const groups = await this.client.getGroupList();
    return {
      data: (groups ?? []).map((g) => ({
        id: String(g.group_id),
        name: String(g.group_name ?? g.group_id),
      })),
    };
  }

  override async getGuildMember(
    guildId: string,
    userId: string,
  ): Promise<Universal.GuildMember> {
    this.assertConnected();
    const m = await this.client.getGroupMemberInfo(
      Number.parseInt(guildId, 10),
      Number.parseInt(userId, 10),
    );
    return {
      user: {
        id: String(m.user_id ?? userId),
        name: String(m.nickname ?? userId),
      },
      nick: m.card ? String(m.card) : undefined,
      roles: m.role ? [{ id: String(m.role) }] : undefined,
    };
  }

  override async getGuildMemberList(
    guildId: string,
  ): Promise<Universal.List<Universal.GuildMember>> {
    this.assertConnected();
    const members = await this.client.getGroupMemberList(
      Number.parseInt(guildId, 10),
    );
    return {
      data: (members ?? []).map((m) => ({
        user: {
          id: String(m.user_id),
          name: String(m.nickname ?? m.user_id),
        },
        nick: m.card ? String(m.card) : undefined,
        roles: m.role ? [{ id: String(m.role) }] : undefined,
      })),
    };
  }

  override async kickGuildMember(
    guildId: string,
    userId: string,
    permanent?: boolean,
  ): Promise<void> {
    this.assertConnected();
    await this.client.setGroupKick(
      Number.parseInt(guildId, 10),
      Number.parseInt(userId, 10),
      { rejectAddRequest: Boolean(permanent) },
    );
  }

  override async muteGuildMember(
    guildId: string,
    userId: string,
    duration: number,
  ): Promise<void> {
    this.assertConnected();
    await this.client.setGroupBan(
      Number.parseInt(guildId, 10),
      Number.parseInt(userId, 10),
      Math.max(0, Math.floor(duration / 1000)),
    );
  }

  override async createReaction(
    _channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    this.assertConnected();
    await this.client.setMsgEmojiLike(Number.parseInt(messageId, 10), emoji, true);
  }

  override async deleteReaction(
    _channelId: string,
    messageId: string,
    emoji: string,
  ): Promise<void> {
    this.assertConnected();
    await this.client.setMsgEmojiLike(Number.parseInt(messageId, 10), emoji, false);
  }

  override async handleFriendRequest(
    messageId: string,
    approve: boolean,
    _comment?: string,
  ): Promise<void> {
    this.assertConnected();
    await this.client.setFriendAddRequest(messageId, approve);
  }

  override async handleGuildRequest(
    messageId: string,
    approve: boolean,
    comment?: string,
  ): Promise<void> {
    this.assertConnected();
    const idx = messageId.indexOf(":");
    const subType = idx > 0 ? messageId.slice(0, idx) : "invite";
    const flag = idx > 0 ? messageId.slice(idx + 1) : messageId;
    await this.client.setGroupAddRequest(flag, {
      subType: subType === "add" ? "add" : "invite",
      approve,
      reason: comment,
    });
  }
}
