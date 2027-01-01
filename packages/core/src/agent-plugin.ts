import { randomUUID } from "node:crypto";
import { groupInput, relevantAmbient } from "./group-memory/input.js";
import { channelScope } from "./group-memory/store.js";
import type { IndexedMemoryRow } from "./memory-index.js";
import { canonicalizeRoomId } from "./memory.js";
import type { ImageAttachment } from "@mizar/sdk";
import type { Context, Schema as SchemaType } from "cordis";

import type { Session } from "./channel.js";
import { accountRoomId, h, Logger, Schema } from "./runtime.js";

import type {
  MegrezAgentPolicyConfig,
  MegrezBotConfig,
  MegrezChannelAdapter,
  MegrezSessionExtensions,
} from "./config.js";
import { toolAccess } from "./lifeline/tool-access.js";
import { sessionModelStatus } from "./bot-config/models.js";
import { effortCommand, modelCommand } from "./bot-config/settings.js";
import { resolveMessageRoute } from "./messaging/route.js";
import { createTurnSinkForSession } from "./turn-sink.js";

const logger = new Logger("megrez:agent");

export interface MegrezAgentPluginConfig extends MegrezAgentPolicyConfig {}

export const name = "megrez-agent";

export const inject = {
  required: ["lifeline"],
  optional: ["mizar", "team", "megrezMemory", "health", "http", "agy", "federation"],
};

export const Config: SchemaType<MegrezAgentPluginConfig> = Schema.object({
  dmPolicy: Schema.union(["owner-only", "all"]).default("all"),
  allowHostToolsInGroup: Schema.boolean().default(false),
  errorReply: Schema.string().default("刚才信号有点波动，稍等再试一下吧。"),
  inputGuard: Schema.any(),
  aliases: Schema.array(String).default([]),

  blockedUsers: Schema.array(String).default([]),
  allowedUsers: Schema.array(String).default([]),
  allowedChannels: Schema.array(String).default([]),
}) as unknown as SchemaType<MegrezAgentPluginConfig>;

function cleanIdList(list: string[] | undefined): string[] {
  return (list ?? []).map((s) => s.trim()).filter(Boolean);
}

function isBlockedUser(
  blocked: string[] | undefined,
  platform: string,
  userId: string | undefined,
): boolean {
  const clean = cleanIdList(blocked);
  if (clean.length === 0 || !userId) return false;
  return clean.includes(userId) || clean.includes(`${platform}:${userId}`);
}

function matchAllowlist(
  list: string[] | undefined,
  platform: string,
  id: string | undefined,
): boolean {
  const clean = cleanIdList(list);
  if (clean.length === 0) return true;
  if (!id) return false;
  return clean.includes(id) || clean.includes(`${platform}:${id}`);
}



function steerFailureMessage(reason?: string): string {
  const code = reason ?? "unknown";
  switch (code) {
    case "idle":
      return `No active turn is running (reason: ${code}).`;
    case "unsupported":
      return `This session does not support steering (reason: ${code}).`;
    case "attachments":
      return `This session does not support steering with attachments (reason: ${code}).`;
    case "in_progress":
      return `Steering is already in progress (reason: ${code}).`;
    case "rejected":
      return `Steering was rejected (reason: ${code}).`;
    case "injection_failed":
      return `Steer result unknown (reason: ${code}): 结果未知，勿重复发送。`;
    default:
      return `Steering failed (reason: ${code}).`;
  }
}

export function formatSpeakerHeader(opts: {
  platform: string;
  userId?: string;
  userName?: string;
  messageId?: string;
  isGroup: boolean;
  isOwner: boolean;
}): string {
  const roleTag = opts.isOwner ? "owner" : "member";
  const label = (opts.userName || opts.userId || "user")
    .replace(/[\r\n\[\]()]/g, " ")
    .trim()
    .slice(0, 40);
  const idPart = opts.userId ? `id:${opts.userId}, ` : "";
  const msgPart = opts.messageId ? `, msg:${opts.messageId}` : "";
  return `[via ${opts.platform} · ${label}(${idPart}role:${roleTag}${msgPart})] `;
}

function parseDataUrlImage(src: string): ImageAttachment | null {
  const m = src.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (!m) return null;
  return { mediaType: m[1]!, data: m[2]! };
}

async function extractSessionImages(
  ctx: Context,
  session: Session,
): Promise<ImageAttachment[]> {
  // Extract images from both the current message AND any quoted message (deduped, capped at 6)
  const ownImgs = h.select(session.elements ?? [], "img");
  const quotedImgs = session.quote?.elements?.length
    ? h.select(session.quote.elements, "img")
    : [];
  const allImgs = [...ownImgs, ...quotedImgs];
  if (allImgs.length === 0) return [];
  const uniqueSrcs: string[] = [];
  const seenSrc = new Set<string>();
  for (const el of allImgs) {
    if (uniqueSrcs.length >= 6) break;
    const src = typeof el.attrs?.src === "string" ? el.attrs.src : "";
    if (!src || seenSrc.has(src)) continue;
    seenSrc.add(src);
    uniqueSrcs.push(src);
  }
  const fetched = await Promise.all(
    uniqueSrcs.map(async (src): Promise<ImageAttachment | null> => {
      const inline = parseDataUrlImage(src);
      if (inline) return inline;
      if (/^https?:\/\//i.test(src) && ctx.http) {
        try {
          const res = await ctx.http("GET", src, {
            responseType: "arraybuffer",
            timeout: 15_000,
          } as Parameters<typeof ctx.http>[2]);
          const buf = Buffer.from(res.data as ArrayBuffer);
          const ct =
            res.headers?.get("content-type")?.split(";")[0]?.trim() ||
            "image/jpeg";
          if (buf.length > 0 && buf.length <= 15 * 1024 * 1024) {
            return {
              mediaType: ct.startsWith("image/") ? ct : "image/jpeg",
              data: buf.toString("base64"),
            };
          }
        } catch {
          // Ignore unfetchable image
        }
      }
      return null;
    }),
  );
  return fetched.filter((x): x is ImageAttachment => x !== null);
}

function resolveLifelineKey(
  session: Session,
  botId: string,
): { lifelineKey: string; isGroup: boolean; roomId?: string } {
  const isGroup = !session.isDirect;
  const accountId = session.selfId?.trim();
  if (!accountId) {
    throw new Error("Missing channel account identity.");
  }
  if (!isGroup) {
    if (session.verifiedOwner === true) {
      return { lifelineKey: `dm:${botId}`, isGroup: false };
    }
    return {
      lifelineKey: `dm:${session.platform}:${accountId}:${session.userId || session.channelId || "guest"}:${botId}`,
      isGroup: false,
    };
  }
  const channelId = session.guildId || session.channelId;
  if (!channelId) {
    throw new Error("Missing group channel identity.");
  }
  const groupKey = accountRoomId(session.platform, accountId, channelId);
  const speaker = session.platform === "qq" ? ":speaker=" + encodeURIComponent(session.userId || session.messageId || randomUUID()) : "";
  return {
    lifelineKey: `group:${groupKey}${speaker}:${botId}`,
    isGroup: true,
    roomId: groupKey,
  };
}

async function verifyChannelOwnerOnline(
  ctx: Context,
  session: Session,
): Promise<boolean> {
  session.verifiedOwner = false;
  const platform = session.platform?.trim();
  const accountId = session.selfId?.trim();
  const userId = session.userId?.trim();
  if (!platform || !accountId || !userId) return false;
  try {
    const federation = ctx.get("federation");
    if (!federation) return false;
    session.verifiedOwner =
      (await federation.verifyChannelOwner(platform, accountId, userId)) === true;
    return session.verifiedOwner === true;
  } catch (err) {
    session.verifiedOwner = false;
    logger.warn(
      `Channel owner verification failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function requireVerifiedChannelOwner(
  ctx: Context,
  session: Session,
): Promise<boolean> {
  if (session.verifiedOwner !== true) return false;
  return await verifyChannelOwnerOnline(ctx, session);
}

/**
 * Native Koishi plugin bridging Koishi Sessions, Middlewares, and Commands
 * into Megrez's DS-Bot Zero-Session Permanent Lifeline & Mizar runtime.
 */
export function apply(
  ctx: Context,
  config: MegrezAgentPluginConfig = {},
): void {
  const guardConfig = config.inputGuard as unknown as Record<string, unknown> | undefined;
  if (guardConfig && typeof guardConfig === "object") {
    const retired = ["onReject", "rejectEmoji", "rejectReply"].filter(
      (key) => guardConfig[key] !== undefined,
    );
    if (retired.length > 0) {
      throw new Error(`Retired inputGuard field(s): ${retired.join(", ")}`);
    }
  }
  const retiredConfig = config as unknown as Record<string, unknown>;
  const retiredChannelKeys = [
    "groupContextBuffer",
    "groupContextMaxMessages",
    "rateLimitWindowSec",
    "rateLimitMax",
    "emptyMentionTimeoutSec",
  ].filter((key) => retiredConfig[key] !== undefined);
  if (retiredChannelKeys.length > 0) {
    throw new Error(`Retired agent field(s): ${retiredChannelKeys.join(", ")}`);
  }
  const dmPolicy = config.dmPolicy ?? "all";
  const allowHostToolsInGroup = Boolean(config.allowHostToolsInGroup);
  const errorReplyFallback =
    config.errorReply?.trim() || "刚才信号有点波动，稍等再试一下吧。";
  ctx.root.megrezAgentPolicy = {
    aliases: config.aliases ?? [],
    inputGuard: config.inputGuard,
  };

  // Silently drop blocked users and disallowed users/channels at the earliest entry point
  if (
    cleanIdList(config.blockedUsers).length > 0 ||
    cleanIdList(config.allowedUsers).length > 0 ||
    cleanIdList(config.allowedChannels).length > 0
  ) {
    ctx.middleware(async (session, next) => {
      session.verifiedOwner = false;
      if (isBlockedUser(config.blockedUsers, session.platform, session.userId)) {
        return;
      }
      if (!matchAllowlist(config.allowedUsers, session.platform, session.userId)) {
        return;
      }
      if (
        !session.isDirect &&
        !matchAllowlist(
          config.allowedChannels,
          session.platform,
          session.guildId || session.channelId,
        )
      ) {
        return;
      }
      return next();
    }, true);
  }

  ctx.middleware(async (session, next) => {
    await verifyChannelOwnerOnline(ctx, session);
    return next();
  }, true);

  // Enforce owner-only 1:1 DM policy before commands & AI middleware (group chats remain open)
  if (dmPolicy === "owner-only") {
    ctx.middleware(async (session, next) => {
      if (session.isDirect && session.verifiedOwner !== true) {
        return;
      }
      return next();
    }, true);
  }

  // ── 1. Declarative Koishi Slash Commands ──

  const resolveCommandBot = (session: Session): MegrezBotConfig => {
    const route = resolveMessageRoute(ctx, session);
    if (route.ambiguous) {
      throw new Error("消息中的 Bot 目标不唯一，请明确指定。");
    }
    if (!route.bot) {
      throw new Error(
        session.megrezDefaultBot
          ? `未找到指定的 Bot：${session.megrezDefaultBot}`
          : "未找到当前渠道的 Bot。",
      );
    }
    return route.bot;
  };

  ctx
    .command("bot", "查看当前永久对话状态、模型与 Bot 团队")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey, isGroup } = resolveLifelineKey(
        session,
        bot.id,
      );
      const life = ctx.lifeline.getLifeline(lifelineKey);
      const pressure = await ctx.lifeline.getContextPressure(lifelineKey);
      const info = ctx.mizar?.isRunning ? ctx.mizar.client.ready : null;
      const { provider, model } = sessionModelStatus(ctx, lifelineKey, bot, info);
      const pct = pressure ? `${Math.round(pressure.ratio * 100)}%` : "0%";

      const lines = [
        `Bot: ${bot.name} (id=${bot.id}${bot.role ? `, role=${bot.role}` : ""})`,
        `Lifeline: ${lifelineKey} (${isGroup ? "group" : "permanent 1:1 DM"})`,
        `Continuity: Part ${life?.activePartNumber ?? 1} (archived parts: ${life?.segments.length ?? 0}, context: ${pct})`,
        `Model: ${provider} / ${model}`,
      ];
      const bots = ctx.team?.listBots() ?? [];
      if (bots.length > 0) {
        lines.push("", "Team Bots:");
        for (const b of bots) {
          const status = ctx.team?.getBotLiveStatus(b.id) ?? "idle";
          const mainTag = ctx.team?.isMainBot(b.id) ? " [Main]" : "";
          const privTag = b.private ? " [Private]" : "";
          lines.push(
            `- ${b.id} (${b.name}${b.role ? ` · ${b.role}` : ""})${mainTag}${privTag} status=${status}`,
          );
        }
      }
      return lines.join("\n");
    });

  ctx
    .command("model [query:text]", "查看或切换当前 Bot 的全局模型")
    .action(async ({ session }, query) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const trimmed = (query ?? "").trim();
      try {
        const { effective, catalog, reset } = await modelCommand(ctx, bot, trimmed);
        const label = `${effective.provider ?? "default"} / ${effective.model ?? "(default)"}`;
        if (reset) return `Reset model (${bot.name}) to default: ${label}`;
        if (trimmed) return `Switched model (${bot.name}) to: ${label}`;
        const lines = [`Current model (${bot.name}): ${label}`];
        if (catalog.length) {
          lines.push("", "Available models:");
          catalog.forEach((m, i) => {
            const star = m.provider === effective.provider && m.model === effective.model ? " *" : "";
            lines.push(`${i + 1}. ${m.provider} / ${m.model}${m.name ? ` (${m.name})` : ""}${star}`);
          });
          lines.push("", "Switch: /model <number|model_id|provider:model_id> or /model reset");
        }
        return lines.join("\n");
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });

  ctx
    .command("effort [level:text]", "查看或修改当前 Bot 的全局思考强度（reasoningEffort）")
    .action(async ({ session }, levelArg) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const level = (levelArg ?? "").trim();
      try {
        const result = await effortCommand(ctx, bot, level);
        if (result.reset) return `Reset reasoning effort (${bot.name}) to default: ${result.defaultEffort}`;
        if (level) return `Reasoning effort (${bot.name}) set to: ${result.effort}`;
        return [
          `Reasoning effort (${bot.name}): ${result.effort}${result.override ? ` (override; default=${result.defaultEffort})` : ""}`,
          result.supportsReasoning
            ? `Available (${result.model}): ${result.validLevels.join(" | ")} | reset`
            : `Available: (not supported by ${result.model})`,
          `Usage: /effort <level>`,
        ].join("\n");
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });

  ctx
    .command("memory [scope:text]", "查看当前会话可见的长期记忆")
    .action(async ({ session }, scopeArg) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const mem = ctx.megrezMemory;
      if (!mem) return "Memory service is disabled.";
      const route = resolveMessageRoute(ctx, session);
      if (route.ambiguous) return "消息中的 Bot 目标不唯一，请明确指定。";
      const bot = route.bot;
      if (!bot) {
        return session.megrezDefaultBot
          ? `未找到指定的 Bot：${session.megrezDefaultBot}`
          : "未找到当前渠道的 Bot。";
      }
      const { isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
      );
      const arg = (scopeArg ?? "").trim().toLowerCase();
      const rows: IndexedMemoryRow[] = [];
      const seen = new Set<string>();
      const addRows = (entries: IndexedMemoryRow[]) => {
        for (const entry of entries) {
          if (seen.has(entry.id)) continue;
          seen.add(entry.id);
          rows.push(entry);
        }
      };
      const readBot = () => {
        const snap = mem.inspectMemory({
          botId: bot.id,
          scopeFilter: "bot",
          limit: 500,
        });
        addRows(
          snap.entries.filter(
            (e) => e.scope === "bot" && e.targetId === bot.id,
          ),
        );
      };
      const readRoom = () => {
        const snap = mem.inspectMemory({
          roomId,
          scopeFilter: "channel",
          limit: 500,
        });
        addRows(
          snap.entries.filter(
            (e) =>
              e.scope === "channel" &&
              canonicalizeRoomId(e.targetId ?? "") ===
                canonicalizeRoomId(roomId ?? ""),
          ),
        );
      };
      const readGlobal = () => {
        const snap = mem.inspectMemory({
          scopeFilter: "global",
          limit: 500,
        });
        addRows(snap.entries.filter((e) => e.scope === "global"));
      };
      let label: string;
      if (isGroup) {
        if (!roomId) return "无法确定当前群聊的记忆范围。";
        if (!arg || arg === "all") {
          readRoom();
          readBot();
          label = `channel:${roomId} + bot:${bot.id}`;
        } else if (arg === "channel") {
          readRoom();
          label = `channel:${roomId}`;
        } else if (arg === "bot") {
          readBot();
          label = `bot:${bot.id}`;
        } else {
          return `群聊中禁止查看该记忆范围（${arg}）；仅可读取当前群 channel 或当前 Bot bot 记忆。`;
        }
      } else if (!arg || arg === "bot") {
        readBot();
        label = `bot:${bot.id}`;
      } else if (arg === "global") {
        readGlobal();
        label = "global";
      } else if (arg === "all") {
        readGlobal();
        readBot();
        label = `global + bot:${bot.id}`;
      } else {
        return `不支持的记忆范围：${arg}。私聊仅可读取当前 Bot bot 或 global。`;
      }
      const topics = new Set(rows.map((e) => e.topic || "core")).size;
      const lines = [
        `Memory (${label}, active=${rows.length}, topics=${topics})`,
      ];
      if (rows.length === 0) {
        lines.push("No long-term memories yet. Say \"记住：...\" to save a durable preference or fact.");
      } else {
        for (const e of rows) {
          const scopeLabel = e.targetId ? `${e.scope}:${e.targetId}` : e.scope;
          const topicLabel = e.topic ? `#${e.topic}` : "core";
          const pin = e.pinned ? " [pin]" : "";
          const until = e.untilMs
            ? ` [until ${new Date(e.untilMs).toISOString().slice(0, 10)}]`
            : "";
          lines.push(`- (${scopeLabel}/${topicLabel}${pin}${until}) ${e.text}`);
        }
      }
      return lines.join("\n");
    });

  ctx
    .command("history [arg:text]", "完整加载当前对话上下文历史（支持 all / part <N> / <条数>）")
    .action(async ({ session }, arg) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id);
      const raw = (arg ?? "").trim().toLowerCase();
      const all = raw === "all";
      const partMatch = /^part\s+(\d+)$/.exec(raw);
      const partNumber = partMatch ? Number.parseInt(partMatch[1]!, 10) : undefined;
      const limit = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 1000;
      const hist = await ctx.lifeline.getFullHistory(lifelineKey, {
        all,
        partNumber,
        limit,
      });
      if (hist.messages.length === 0) {
        return `No conversation history yet (${bot.name}, Part ${hist.activePartNumber}).`;
      }
      const header = `History (${bot.name} · ${all ? "all parts" : `Part ${partNumber ?? hist.activePartNumber}`} · ${hist.messages.length} messages):`;
      const body = hist.messages.map((m) => {
        const who = m.role === "user" ? "You" : bot.name;
        const clean = m.content.replace(/^\[via\s+cli(?:\s*·\s*role:\w+)?\]\s*/i, "");
        return `[P${m.partNumber} #${m.seq}] ${who}:\n${clean}`;
      });
      return [header, "", ...body].join("\n\n");
    });

  const startPart = async (session: Session | undefined, withHandoff: boolean) => {
    if (!session) return;
    if (!(await requireVerifiedChannelOwner(ctx, session))) {
      return "仅管理员可执行该命令。";
    }
    const bot = resolveCommandBot(session);
    const { lifelineKey, isGroup, roomId } = resolveLifelineKey(session, bot.id);
    if (ctx.lifeline.isBusy(lifelineKey)) {
      return "Bot is currently busy. Wait for it to finish or send /stop first.";
    }
    const next = await ctx.lifeline.startNewPart(lifelineKey, {
      bot,
      withHandoff,
      isOwner: session.verifiedOwner === true,
      reason: "manual",
      isGroup,
      roomId,
      accountId: session.selfId,
    });
    if (withHandoff) return `Started Part ${next.partNumber} with handoff.`;
    return `Started clean Part ${next.partNumber}. Earlier history stays searchable via read_own_chat(), and long-term memories remain intact.`;
  };

  ctx.command("new-part", "开启干净的新段，保留长期记忆与可搜历史")
    .alias("new")
    .alias("clear")
    .action(({ session }) => startPart(session, false));
  ctx.command("handoff", "交接当前工作并开启新段")
    .action(({ session }) => startPart(session, true));

  ctx
    .command("steer <text:text>", "向进行中的回合中途插话")
    .action(async ({ session }, text) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      if (!text?.trim()) return "Usage: /steer <message>";
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id);
      const res = await ctx.lifeline.steer(lifelineKey, text.trim(), {
        platform: session.platform,
        channelId: session.channelId ?? "",
        userId: session.userId,
        accountId: session.selfId,
      });
      return res.accepted === true
        ? `Steered message into active turn${res.messageId ? ` (#${res.messageId.slice(0, 8)})` : ""}.`
        : steerFailureMessage(res.reason);
    });

  ctx
    .command("resume", "继续上次中断的回合")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey, isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
      );
      if (!ctx.lifeline.canResume(lifelineKey)) {
        return "No interrupted turn available to resume.";
      }
      const result = await ctx.lifeline.resumeTurn({
        lifelineKey,
        bot,
        isMainBot: ctx.team?.isMainBot(bot.id),
        isGroup,
        roomId,
        platform: session.platform,
        channelId: session.channelId ?? "",
        accountId: session.selfId,
        userId: session.userId,
        userName: session.username,
        isOwner: session.verifiedOwner === true,
        allowHostToolsInGroup,
        extraPromptSection: ctx.team?.getExtraPromptForBot(bot.id),
        disabledTools: ctx.team?.getDisabledToolsForBot(bot.id),
      });
      if (result.error) return `Resume failed: ${result.error}`;
      return result.text || "(resumed turn completed with empty output)";
    });

  ctx
    .command("stop", "中断当前进行中的生成")
    .alias("cancel")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id);
      const res = await ctx.lifeline.stopTurn(lifelineKey);
      return res.cancelled ? "Stopped active turn." : "Nothing is running.";
    });

  ctx
    .command("compact [focus:text]", "手动原地压缩当前段上下文")
    .action(async ({ session }, focus) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id);
      return await ctx.lifeline.compact(lifelineKey, focus);
    });

  ctx
    .command("tools", "查看当前引擎的可用工具")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { isGroup } = resolveLifelineKey(session, bot.id);
      const tools = await ctx.lifeline.engineForBot(bot).listTools(toolAccess({
        bot, isGroup, isOwner: session.verifiedOwner === true, isMainBot: ctx.team?.isMainBot(bot.id),
        allowHostToolsInGroup: config.allowHostToolsInGroup,
        disabledTools: ctx.team?.getDisabledToolsForBot(bot.id),
      }));
      if (tools.length === 0) return "No tools registered.";
      return tools
        .map((t) => `- ${t.name} [${t.exposure}] - ${t.description}`)
        .join("\n");
    });

  ctx
    .command("mcp", "查看 MCP 服务状态")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const engine = ctx.lifeline.engineForBot(resolveCommandBot(session));
      if (!engine.mcpStatus) return "This engine manages its own MCP servers. Use /tools for Megrez tools.";
      const statuses = await engine.mcpStatus();
      if (statuses.length === 0) return "No MCP servers configured.";
      return statuses
        .map(
          (s) =>
            `- ${s.name}: ${s.state}${s.toolsCount !== null ? ` (${s.toolsCount} tools)` : ""}${s.error ? ` error=${s.error}` : ""}`,
        )
        .join("\n");
    });

  ctx
    .command("plugins", "查看已加载的 Koishi/Megrez 插件与服务")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      const names: string[] = [];
      for (const runtime of ctx.root.registry.values()) {
        if (runtime.name) names.push(runtime.name);
      }
      return names.length > 0
        ? `Loaded Koishi/Megrez plugins (${names.length}):\n${names.map((n) => `- ${n}`).join("\n")}`
        : "No named plugins loaded.";
    });

  ctx
    .command("status", "查看零噪音系统健康面板")
    .action(async ({ session }) => {
      if (!session) return;
      if (!(await requireVerifiedChannelOwner(ctx, session))) {
        return "仅管理员可执行该命令。";
      }
      return ctx.health
        ? ctx.health.formatSummary()
        : "Health service is not enabled.";
    });

  // ── 2. AI Agent Middleware (runs AFTER Koishi commands & higher-priority plugins) ──

  ctx.middleware(async (session, next) => {
    // Allow other middlewares (e.g. @megrez/plugin-x URL auto-detection) and commands to run first!
    return next(async () => {
      if (session.argv?.command) return;

      // Allowlist checks
      if (!matchAllowlist(config.allowedUsers, session.platform, session.userId)) {
        return;
      }
      if (
        !session.isDirect &&
        !matchAllowlist(
          config.allowedChannels,
          session.platform,
          session.guildId || session.channelId,
        )
      ) {
        return;
      }

      const isDirect = session.isDirect;
      const ext = session as unknown as MegrezSessionExtensions;
      const signals = session.evaluateTurnSignals();
      if (signals.rejected) {
        logger.warn("Turn rejected by channel signal.");
        return;
      }
      if (signals.suppressed) return;
      if (!session.selfId?.trim()) {
        logger.warn("Missing channel account identity; refusing turn.");
        return;
      }
      if (session.verifiedOwner === true) {
        await requireVerifiedChannelOwner(ctx, session);
      }

      const route = resolveMessageRoute(ctx, session);
      if (route.ambiguous) {
        logger.warn("Ambiguous bot target; refusing to route.");
        return;
      }
      const routedBot = route.bot;
      if (!routedBot) {
        if (session.megrezDefaultBot) {
          try {
            await session.send(`未找到指定的 Bot：${session.megrezDefaultBot}`);
          } catch (err) {
            logger.warn("Failed to report missing bot target:", err);
          }
        }
        return;
      }
      const channelGroupPolicy = session.megrezGroupPolicy ?? "mention";
      if (
        !isDirect &&
        channelGroupPolicy === "mention" &&
        !session.stripped?.appel &&
        !session.stripped?.atSelf &&
        !signals.wake?.bypassMention &&
        !route.quotedSelf &&
        !route.addressedByName
      ) return;
      if (signals.wake && !session.runTurnPolicyGate()) return;

      const signalBotRef = signals.wake?.botId?.trim();
      const signalBot = signalBotRef
        ? ctx.team?.findBotByRef(signalBotRef)
        : undefined;
      if (signalBotRef && !signalBot) {
        logger.warn(`Unknown wake bot target: ${signalBotRef}`);
        return;
      }
      const bot =
        (!route.matchedAlias && !session.megrezDefaultBot && signalBot
          ? signalBot
          : undefined) ?? routedBot;
      if (signals.wake?.ambient) ext.megrezAmbient = signals.wake.ambient;
      if (signals.wake?.recentGroupLines) {
        ext.megrezRecentGroupLines = signals.wake.recentGroupLines;
      }
      const { messageText } = route;
      const images = await extractSessionImages(ctx, session);
      if (!messageText && images.length === 0 && !session.quote?.content) return;

      const { lifelineKey, isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
      );
      if (isGroup && roomId && ctx.team) {
        const channelId = session.guildId || session.channelId || roomId;
        const existing = ctx.team.coordination.getTeamGroup(roomId);
        if (!existing) {
          ctx.team.coordination.upsertTeamGroup({
            id: roomId,
            platform: session.platform,
            channelId,
            name: channelId,
            defaultBotId: bot.id,
          });
        }
      }
      const senderIsOwner = session.verifiedOwner === true;

      // Optional channel adapter turn-trigger hook (e.g. SnowLuma QQ pre-ack emoji reaction)
      const channelAdapter = session.bot as unknown as MegrezChannelAdapter;
      if (typeof channelAdapter?.onTurnTrigger === "function") {
        void Promise.resolve(channelAdapter.onTurnTrigger(session)).catch(
          () => undefined,
        );
      }


      const prefix = formatSpeakerHeader({
        platform: session.platform,
        userId: session.userId,
        userName: session.username,
        messageId: session.messageId,
        isGroup,
        isOwner: senderIsOwner,
      });
      const text = messageText || "(sent image)";
      const quote = session.quote?.content || session.quote?.id ? {
        id: session.quote.id, author: session.quote.user?.name, text: (session.quote.content || "(media)").slice(0, 1200),
      } : undefined;
      const actor = session.userId || randomUUID();
      const source = session.messageId || randomUUID();
      const request = {
        speaker: prefix, source, text, quote, timestamp: session.timestamp,
        ambient: relevantAmbient((ext.megrezAmbient ?? []).filter((line) => line.id !== quote?.id), actor, text),
        channel: ext.megrezContextPrefix?.trim(),
      };
      const groups = ctx.megrezMemory?.index.groups;
      const scope = channelScope(bot.id, roomId ?? "");
      const question = isGroup && roomId && groups ? groups.begin(scope, actor, request, false) : undefined;
      const packet = question && groups ? groups.context(question, bot.id) : undefined;
      const input = isGroup ? groupInput(request, packet?.context ?? "") : [
        request.channel,
        quote ? "[Replying to " + (quote.id ? "#" + quote.id + " " : "") + (quote.author ? quote.author + ": " : "") + quote.text + "]" : undefined,
        prefix + text,
      ].filter(Boolean).join("\n");

      const sink = await createTurnSinkForSession(session);
      try {
        const turnRequest = {
          lifelineKey,
          bot,
          isMainBot: ctx.team?.isMainBot(bot.id),
          isGroup,
          roomId,
          platform: session.platform,
          channelId: session.channelId ?? session.guildId ?? session.userId ?? "unknown",
          accountId: session.selfId,
          userId: session.userId,
          userName: session.username,
          isOwner: senderIsOwner,
          allowHostToolsInGroup,
          input,
          images,
          extraPromptSection: ctx.team?.getExtraPromptForBot(bot.id),
          disabledTools: ctx.team?.getDisabledToolsForBot(bot.id),
          preTurnNotices: ctx.team?.consumePendingNotesForBot(bot.id),
          sink,
        };
        const res = await ctx.lifeline.sendTurn(turnRequest);

        let replyId: string | undefined;
        if (res.error && !res.deliveredViaStream) {
          logger.error(`Agent turn error (${lifelineKey}): ${res.error}`);
          await session.send(
            session.platform === "cli"
              ? `Error: ${res.error}`
              : errorReplyFallback,
          );
        } else if (res.text && !res.deliveredViaStream) {
          let handledByPlugin = false;
          if (ext.megrezBeforeSendReply?.length) {
            for (const hook of ext.megrezBeforeSendReply) {
              try {
                const outcome = await hook({
                  botId: bot.id,
                  replyText: res.text,
                  usedTools: res.usedTools ?? [],
                  isOwner: senderIsOwner,
                  isDirect,
                });
                if (outcome?.handled) {
                  handledByPlugin = true;
                  break;
                }
              } catch (hookErr) {
                logger.warn("megrezBeforeSendReply hook error:", hookErr);
              }
            }
          }
          if (!handledByPlugin) {
            replyId = (await session.send(res.text))[0];
          }
        }
        if (groups && packet && !res.error) groups.complete(scope, packet, bot.id, res.text ?? "", replyId);

        if (ext.megrezOnTurnComplete?.length) {
          for (const cb of ext.megrezOnTurnComplete) {
            try {
              cb({
                botId: bot.id,
                replyText: res.text ?? "",
                hasError: Boolean(res.error),
              });
            } catch {
              // Ignore listener errors
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Agent turn failed:", err);
        await sink?.abort?.(msg);
        await session.send(
          session.platform === "cli" ? `Error: ${msg}` : errorReplyFallback,
        );
      }
    });
  });
}
