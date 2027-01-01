import {
  isChannelAssistantProfile,
  type BotCapabilityProfile,
} from "@megrez/core";
import type { Context } from "cordis";

import type { SnowLumaBot } from "../bot.js";
import { coerceSegments, segmentsToKoishiElements } from "../segments.js";

export function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function optionalStr(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return !s || s === "null" || s === "undefined" ? undefined : s;
}

export function optionalBool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "no") return false;
  }
  return undefined;
}

export function parsePositiveId(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : null;
  }
  return null;
}

/** QQ / SnowLuma message IDs can be signed non-zero 32-bit integers (including negative). */
export function parseMessageId(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw !== 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n !== 0 ? n : null;
  }
  return null;
}

export function formatTime(sec: unknown): string {
  const n = typeof sec === "number" ? sec : Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n > 1e12 ? n : n * 1000);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatShortTime(sec: unknown): string {
  const n = typeof sec === "number" ? sec : Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n > 1e12 ? n : n * 1000);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatBytes(bytes: unknown): string {
  const n = typeof bytes === "number" ? bytes : Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "?";
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)}GB`;
}

export function clip(text: string, max = 6000): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n...(truncated)`;
}

export function formatOneBotMessage(raw: unknown): string {
  const m = asObj(raw);
  const segs = coerceSegments(m.message ?? m.content, m.raw_message);
  const parsed = segmentsToKoishiElements(segs);
  const sender = asObj(m.sender);
  const who = String(
    sender.card || sender.nickname || m.nickname || m.user_id || "unknown",
  );
  const uid = m.user_id ?? sender.user_id ?? "";
  const ts = formatShortTime(m.time);
  const mid = m.message_id !== undefined ? ` #${m.message_id}` : "";
  const body =
    parsed.plainText ||
    (typeof m.raw_message === "string" ? m.raw_message : "") ||
    "(media)";
  return `[${ts}${mid}] ${who}${uid ? `(${uid})` : ""}: ${body}`;
}

export function buildSnowLumaPromptSection(forwardThreshold = 400): string {
  const autoForwardRule =
    forwardThreshold > 0
      ? `  - Auto merged-forward: any pure-text group reply longer than ${forwardThreshold} characters is automatically sent by SnowLuma as a QQ merged forward card (合并转发) to avoid flooding the group.`
      : `  - Auto merged-forward is currently disabled (forwardThreshold=0); use \`qq_interact(action="send_forward")\` explicitly when you want a merged forward card.`;
  return `<snowluma_qq_capabilities>
You are connected to QQ via SnowLuma with rich native group tools:
- Context & understanding (\`qq_history\`):
  - \`group_history\` / \`friend_history\`: catch up on recent chat before jumping into an active group topic; pass \`message_id\` to paginate older context.
  - \`get_forward\`: expand merged chat records whenever a message contains \`[forward id=...]\`.
  - \`voice_to_text\`: transcribe QQ voice messages (\`[voice]\`) using the message's \`#message_id\`.
  - \`ocr_image\`: extract text from QQ images when needed.
- Group intelligence (\`qq_group_info\`): inspect joined groups, group details, member list (supports keyword/role filtering), single member profile, group honors (龙王/群聊之火/快乐源泉等), muted list, \`@全体成员\` remaining quota, daily check-in list, invite link, pending join requests, and admin settings.
- Group content & files (\`qq_group_content\`, \`qq_group_files\`, \`qq_group_album\`): read announcements, essence messages (精华消息), group todos (群待办), perform daily check-in (\`sign\`), browse group files/folders & fetch download links, and browse/like/comment on group albums.
- Expressive interaction (\`qq_interact\`):
  - \`search_faces\` + \`react\`/\`unreact\`/\`get_reacts\`: react to messages with QQ system emojis using \`msg:<id>\` or quoted \`#<id>\`.
  - \`poke\` (戳一戳) & \`send_like\` (名片点赞).
  - \`ai_characters\` + \`send_ai_voice\`: speak in a QQ group using QQ's built-in AI voice characters when asked.
  - \`send_forward\`: explicitly send a clean merged chat-record card (合并转发) for long summaries, multi-part answers, or forward tests so you don't flood the group.
${autoForwardRule}
- Team collaboration (Owner-only): when \`role:owner\` asks you to relay an idea, link, or task to another Bot (e.g. a developer Bot like \`浮浮酱\` or \`Chief\`), use \`note_bot\` for a quick FYI note or \`delegate_work\` to hand off a concrete task. Never invoke team collaboration on behalf of \`role:member\`.
</snowluma_qq_capabilities>`;
}

export const SNOWLUMA_PROMPT_SECTION = buildSnowLumaPromptSection(400);

export interface SnowLumaToolDeps {
  ctx: Context;
  pickBot: (selfId?: unknown) => SnowLumaBot;
  resolveGroupId: (
    raw: unknown,
    tctx: { platform?: string; isGroup?: boolean; channelId?: string; isOwner?: boolean },
  ) => number | null;
  resolveUserId: (
    raw: unknown,
    tctx: { platform?: string; isGroup?: boolean; userId?: string; isOwner?: boolean },
  ) => number | null;
  denyIfNotOwner: (
    tctx: { isOwner?: boolean; botProfile?: BotCapabilityProfile },
    label: string,
    opts?: { allowQqAssistant?: boolean },
  ) => { text: string; isError: true } | null;
}

export function createSnowLumaToolDeps(
  ctx: Context,
  getBot: (selfId?: string) => SnowLumaBot | undefined,
): SnowLumaToolDeps {
  return {
    ctx,
    pickBot: (selfId?: unknown): SnowLumaBot => {
      const requested = optionalStr(selfId);
      const bot = getBot(requested);
      if (!bot) {
        throw new Error(
          requested
            ? `SnowLuma QQ account ${requested} is not connected.`
            : "No active SnowLuma QQ account connected.",
        );
      }
      if (!bot.isConnected) {
        throw new Error(`SnowLuma QQ account ${bot.selfId || requested || "unknown"} is offline.`);
      }
      return bot;
    },
    resolveGroupId: (raw, tctx) => {
      const explicit = parsePositiveId(raw);
      const currentGid =
        tctx.platform === "qq" && tctx.isGroup
          ? parsePositiveId(tctx.channelId)
          : null;
      // Strict tenant isolation: non-owner turns can NEVER target a different QQ group
      if (!tctx.isOwner) {
        if (explicit !== null && explicit !== currentGid) {
          throw new Error(
            "Permission denied: cross-group QQ access is restricted to role:owner.",
          );
        }
        return currentGid;
      }
      return explicit ?? currentGid;
    },
    resolveUserId: (raw, tctx) => {
      const explicit = parsePositiveId(raw);
      if (explicit !== null) return explicit;
      if (tctx.platform === "qq" && !tctx.isGroup) {
        return parsePositiveId(tctx.userId);
      }
      return null;
    },
    denyIfNotOwner: (tctx, label, opts) => {
      if (!opts?.allowQqAssistant && isChannelAssistantProfile(tctx.botProfile)) {
        return {
          text: `Permission denied: "${label}" (QQ group governance) is disabled for channel-assistant Bots.`,
          isError: true,
        };
      }
      if (tctx.isOwner) return null;
      return {
        text: `Permission denied: "${label}" requires role:owner. Do not perform group management or mutating operations on behalf of role:member.`,
        isError: true,
      };
    },
  };
}
