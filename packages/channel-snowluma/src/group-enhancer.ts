import {
  accountRoomId,
  h,
  Logger,
  type MegrezSessionExtensions,
} from "@megrez/core";
import type { Context } from "cordis";

const logger = new Logger("snowluma:group");

const GROUP_BUFFER_TTL_MS = 2 * 60 * 60 * 1000;

const GROUP_CONTEXT_MAX_LINE_CHARS = 220;


function sanitizeAmbientText(raw: string): string {
  return raw
    .replace(/<img\b[^>]*\/?>/gi, "[图片]")
    .replace(/<video\b[^>]*\/?>/gi, "[视频]")
    .replace(/<audio\b[^>]*\/?>/gi, "[语音]")
    .replace(/<file\b[^>]*\/?>/gi, "[文件]")
    .replace(/<quote\b[^>]*\/?>/gi, "")
    .replace(/<at\b[^>]*name="([^"]+)"[^>]*\/?>/gi, "@$1")
    .replace(/<at\b[^>]*id="([^"]+)"[^>]*\/?>/gi, "@$1")
    .replace(/\[image:\s*https?:\/\/multimedia\.nt\.qq\.com\.cn\/[^\]]*\]?/gi, "[图片]")
    .replace(/https?:\/\/multimedia\.nt\.qq\.com\.cn\/\S+/gi, "[图片]")
    .replace(/\s+/g, " ")
    .trim();
}

interface BufferedGroupMsg {
  sender: string;
  id: string;
  ts: number;
  line: string;
}

export interface SnowLumaGroupEnhancerConfig {
  groupPolicy?: "mention" | "always";
  /** Buffer ambient (non-mentioned) QQ group messages and inject recent context on trigger (default true) */
  groupContextBuffer?: boolean;
  /** Max ambient QQ group messages buffered per group (default 40) */
  groupContextMaxMessages?: number;
  /** Per-group sliding-window rate limit window in seconds (default 60; 0 disables) */
  rateLimitWindowSec?: number;
  /** Max non-owner turns per group within rateLimitWindowSec (default 20) */
  rateLimitMax?: number;
  /** Timeout in seconds for bare empty `@bot` follow-up waiter (default 60; 0 disables) */
  emptyMentionTimeoutSec?: number;
  /** Greeting text when someone sends a bare empty `@bot` in QQ group */
  emptyMentionReply?: string;
}

function formatClockTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Registers QQ-group-specific runtime UX & protection behaviors inside `@megrez/channel-snowluma`:

 * - Bare empty `@bot` 60-second follow-up waiter
 * - Per-group sliding-window rate limiter (Owner exempt)
 * - Gemini Embedding 2 semantic InputGuard (Owner exempt)
 *
 * Keeps `@megrez/core` completely platform-agnostic!
 */
export function registerSnowLumaGroupEnhancer(
  ctx: Context,
  config: SnowLumaGroupEnhancerConfig = {},
): void {
  const bufferEnabled = config.groupContextBuffer !== false;
  const maxBuffered = Math.min(
    Math.max(config.groupContextMaxMessages ?? 40, 5),
    200,
  );
  const rateLimitWindowMs = Math.max(0, (config.rateLimitWindowSec ?? 60) * 1000);
  const rateLimitMax = Math.max(0, config.rateLimitMax ?? 20);
  const emptyMentionTimeoutMs = Math.max(
    0,
    (config.emptyMentionTimeoutSec ?? 60) * 1000,
  );
  const emptyMentionReply =
    config.emptyMentionReply?.trim() || "嗯？我在，直接说就好。";

  const groupBuffers = new Map<string, BufferedGroupMsg[]>();
  const groupRateWindows = new Map<string, number[]>();
  const emptyMentionWaiters = new Map<string, number>();
  const emptyMentionCooldowns = new Map<string, number>();

  const pushBuffer = (roomId: string, entry: BufferedGroupMsg) => {
    if (!bufferEnabled) return;
    let buf = groupBuffers.get(roomId);
    if (!buf) {
      buf = [];
      groupBuffers.set(roomId, buf);
    }
    buf.push(entry);
    while (buf.length > maxBuffered) buf.shift();
  };

  const peekBuffer = (roomId: string, excludeId?: string, limit = 6): string[] => {
    const buf = groupBuffers.get(roomId);
    if (!buf || buf.length === 0) return [];
    const cutoff = Date.now() - GROUP_BUFFER_TTL_MS;
    return buf
      .filter((m) => m.ts >= cutoff && (!excludeId || m.id !== excludeId))
      .slice(-limit)
      .map((m) => m.line);
  };

  const takeBackground = (roomId: string, sender: string, excludeId?: string) => {
    const cutoff = Date.now() - GROUP_BUFFER_TTL_MS;
    const live = (groupBuffers.get(roomId) ?? []).filter((m) => m.ts >= cutoff && m.id !== excludeId);
    const others = live.filter((m) => m.sender !== sender);
    if (others.length) groupBuffers.set(roomId, others);
    else groupBuffers.delete(roomId);
    return live;
  };

  const checkRateLimit = (roomId: string): boolean => {
    if (rateLimitWindowMs <= 0 || rateLimitMax <= 0) return true;
    const now = Date.now();
    const cutoff = now - rateLimitWindowMs;
    const list = (groupRateWindows.get(roomId) ?? []).filter((t) => t > cutoff);
    if (list.length >= rateLimitMax) {
      groupRateWindows.set(roomId, list);
      return false;
    }
    list.push(now);
    groupRateWindows.set(roomId, list);
    return true;
  };

  // Run after commands & @megrez/plugin-x, right before MegrezAgentPlugin's AI handler
  ctx.middleware(async (session, next) => {
    if (session.platform !== "qq" || session.isDirect) {
      return next();
    }
    if (session.argv?.command) {
      return next();
    }

    const groupPolicy = config.groupPolicy ?? "mention";
    const accountId = session.selfId?.trim();
    const channelId = session.guildId || session.channelId;
    if (!accountId || !channelId) {
      return next();
    }
    const roomId = accountRoomId("qq", accountId, channelId);
    const waiterKey = session.userId ? `${roomId}:${session.userId}` : undefined;
    const hasActiveWaiter = Boolean(
      waiterKey && (emptyMentionWaiters.get(waiterKey) ?? 0) > Date.now(),
    );

    const stripped = session.stripped;
    const rawText = (stripped?.content ?? session.content ?? "").trim();
    const quotedSelf = Boolean(
      session.quote?.user?.id && session.quote.user.id === session.selfId,
    );

    const ext = session as unknown as MegrezSessionExtensions;
    const senderIsOwner = session.verifiedOwner === true;

    const signalState = session.evaluateTurnSignals();
    if (signalState.rejected || signalState.suppressed) {
      return next();
    }

    const isHardExplicitTrigger =
      Boolean(stripped?.atSelf) ||
      Boolean(stripped?.appel) ||
      hasActiveWaiter ||
      Boolean(signalState.wake);

    const hasImages =
      h.select(session.elements ?? [], "img").length > 0 ||
      h.select(session.quote?.elements ?? [], "img").length > 0;

    // 1. Bare empty `@bot` in QQ group -> enforce rate limit & per-user cooldown before replying
    if (
      (isHardExplicitTrigger || quotedSelf) &&
      !hasActiveWaiter &&
      !rawText &&
      !hasImages &&
      !session.quote?.content &&
      emptyMentionTimeoutMs > 0 &&
      waiterKey
    ) {
      const now = Date.now();
      if (!senderIsOwner) {
        const lastEmpty = emptyMentionCooldowns.get(waiterKey) ?? 0;
        if (now - lastEmpty < 15_000 || !checkRateLimit(roomId)) {
          return;
        }
        emptyMentionCooldowns.set(waiterKey, now);
      }
      emptyMentionWaiters.set(waiterKey, now + emptyMentionTimeoutMs);
      await session.send(emptyMentionReply);
      return;
    }


    if (groupPolicy === "mention" && !isHardExplicitTrigger) {
      ext.megrezRecentGroupLines = peekBuffer(roomId, session.messageId, 6);
      let promoted = false;
      session.setTurnPolicyGate(() => {
        if (promoted) return true;
        promoted = true;
        if (!senderIsOwner && !checkRateLimit(roomId)) {
          logger.warn(
            `Rate-limited promoted QQ group turn in ${roomId} from user ${session.userId}`,
          );
          return false;
        }
        ext.megrezAmbient = takeBackground(roomId, session.userId, session.messageId);
        return true;
      });

      if (rawText || hasImages || session.quote?.content) {
        const who = (session.username || session.userId || "user")
          .replace(/[\r\n\[\]]/g, " ")
          .trim()
          .slice(0, 32);
        const uid = session.userId ? `(id:${session.userId})` : "";
        const qRaw = session.quote?.content
          ? sanitizeAmbientText(session.quote.content).slice(0, 72)
          : "";
        const qHint = qRaw
          ? `[Quote ${session.quote?.user?.name || ""}: ${qRaw}] `
          : "";
        const cleanBody = sanitizeAmbientText(rawText);
        const mediaHint =
          h.select(session.elements ?? [], "img").length &&
          !cleanBody.includes("[图片]")
            ? " [图片]"
            : "";
        const snippet = `${qHint}${cleanBody || (mediaHint ? "" : "(media)")}${mediaHint}`
          .trim()
          .slice(0, GROUP_CONTEXT_MAX_LINE_CHARS);
        pushBuffer(roomId, {
          id: session.messageId || `${Date.now()}-${Math.random()}`,
          ts: Date.now(),
          sender: session.userId ?? "",
          line: `[${who}${uid}/${formatClockTime(Date.now())}]: ${snippet}`,
        });
      }
      return next();
    }

    if (waiterKey && hasActiveWaiter) {
      emptyMentionWaiters.delete(waiterKey);
      session.signalTurn({
        action: "wake",
        reason: "empty-mention-waiter",
        bypassMention: true,
      });
    }

    // 3. Per-group sliding-window rate limit (Owner exempt; suppress AI only so sibling plugins like X still run)
    if (!senderIsOwner && !checkRateLimit(roomId)) {
      logger.warn(`Rate-limited QQ group turn in ${roomId} from user ${session.userId}`);
      session.signalTurn({ action: "suppress", reason: "qq-group-rate-limit" });
      return next();
    }

    const buffered = takeBackground(roomId, session.userId, session.messageId);
    ext.megrezRecentGroupLines = buffered.slice(-6).map((item) => item.line);
    ext.megrezAmbient = buffered;

    return next();
  });
}
