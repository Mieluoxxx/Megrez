import { randomUUID } from "node:crypto";
import { groupInput, relevantAmbient } from "./group-memory/input.js";
import { channelScope } from "./group-memory/store.js";
import type { ImageAttachment } from "@mizar/sdk";
import type { Context, Schema as SchemaType } from "cordis";

import type { Session } from "./channel.js";
import { h, Logger, Schema } from "./runtime.js";

import type {
  MegrezAgentPolicyConfig,
  MegrezBotConfig,
  MegrezChannelAdapter,
  MegrezSessionExtensions,
} from "./config.js";
import { toolAccess } from "./lifeline/tool-access.js";
import { sessionModelStatus } from "./bot-config/models.js";
import { effortCommand, modelCommand } from "./bot-config/settings.js";
import { resolveDefaultBot, resolveMessageRoute } from "./messaging/route.js";
import { createTurnSinkForSession } from "./turn-sink.js";

const logger = new Logger("megrez:agent");

export interface MegrezAgentPluginConfig extends MegrezAgentPolicyConfig {}

export const name = "megrez-agent";

export const inject = {
  required: ["lifeline"],
  optional: ["mizar", "team", "megrezMemory", "health", "http", "agy"],
};

export const Config: SchemaType<MegrezAgentPluginConfig> = Schema.object({
  groupPolicy: Schema.union(["mention", "always"]).default("mention"),
  dmPolicy: Schema.union(["owner-only", "all"]).default("all"),
  allowHostToolsInGroup: Schema.boolean().default(false),
  errorReply: Schema.string().default("刚才信号有点波动，稍等再试一下吧。"),
  inputGuard: Schema.any(),
  aliases: Schema.array(String).default([]),
  owners: Schema.array(String).default([]),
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
  if (platform === "cli") return false;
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

function isOwner(
  owners: string[] | undefined,
  platform: string,
  userId: string | undefined,
): boolean {
  return isExplicitOwner(owners, platform, userId);
}

/**
 * Strict speaker identity check for tagging `role:owner` vs `role:member`.
 * Unlike command-level `isOwner()`, when `owners` is unconfigured in IM channels,
 * random group members are NEVER elevated to `role:owner`.
 */
export function isExplicitOwner(
  owners: string[] | undefined,
  platform: string,
  userId: string | undefined,
): boolean {
  if (platform === "cli") return true;
  if (!owners || owners.length === 0 || !userId) return false;
  return owners.includes(userId) || owners.includes(`${platform}:${userId}`);
}

export function formatSpeakerHeader(opts: {
  platform: string;
  userId?: string;
  userName?: string;
  messageId?: string;
  isGroup: boolean;
  isOwner: boolean;
}): string {
  if (opts.platform === "cli") {
    return "[via cli · role:owner] ";
  }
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
  owners?: string[],
): { lifelineKey: string; isGroup: boolean; roomId?: string } {
  const isGroup = !session.isDirect;
  if (!isGroup) {
    // Only explicit Owner shares the permanent cross-channel lifeline (`dm:<botId>`);
    // non-owner IM DMs are strictly isolated per user so CLI/Owner history is never leaked.
    if (isExplicitOwner(owners, session.platform, session.userId)) {
      return { lifelineKey: `dm:${botId}`, isGroup: false };
    }
    return {
      lifelineKey: `dm:${session.platform}:${session.userId || session.channelId || "guest"}:${botId}`,
      isGroup: false,
    };
  }
  const groupKey = `${session.platform}:${session.guildId || session.channelId}`;
  const speaker = session.platform === "qq" ? ":speaker=" + encodeURIComponent(session.userId || session.messageId || randomUUID()) : "";
  return {
    lifelineKey: `group:${groupKey}${speaker}:${botId}`,
    isGroup: true,
    roomId: groupKey,
  };
}

/**
 * Native Koishi plugin bridging Koishi Sessions, Middlewares, and Commands
 * into Megrez's DS-Bot Zero-Session Permanent Lifeline & Mizar runtime.
 */
export function apply(
  ctx: Context,
  config: MegrezAgentPluginConfig = {},
): void {
  const groupPolicy = config.groupPolicy ?? "mention";
  const dmPolicy = config.dmPolicy ?? "all";
  const allowHostToolsInGroup = Boolean(config.allowHostToolsInGroup);
  const errorReplyFallback =
    config.errorReply?.trim() || "刚才信号有点波动，稍等再试一下吧。";
  ctx.root.megrezAgentPolicy = {
    owners: config.owners,
    aliases: config.aliases ?? [],
    groupPolicy,
    inputGuard: config.inputGuard,
  };

  // Silently drop blocked users and disallowed users/channels at the earliest entry point
  if (
    cleanIdList(config.blockedUsers).length > 0 ||
    cleanIdList(config.allowedUsers).length > 0 ||
    cleanIdList(config.allowedChannels).length > 0
  ) {
    ctx.middleware(async (session, next) => {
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

  // Enforce owner-only 1:1 DM policy before commands & AI middleware (group chats remain open)
  if (dmPolicy === "owner-only") {
    ctx.middleware(async (session, next) => {
      if (
        session.isDirect &&
        session.platform !== "cli" &&
        !isExplicitOwner(config.owners, session.platform, session.userId)
      ) {
        return;
      }
      return next();
    }, true);
  }

  // ── 1. Declarative Koishi Slash Commands ──

  const resolveCommandBot = (session: Session): MegrezBotConfig =>
    resolveDefaultBot(ctx, session) ?? { id: "chief", name: "Chief" };

  ctx
    .command("bot", "查看当前永久对话状态、模型与 Bot 团队")
    .action(async ({ session }) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey, isGroup } = resolveLifelineKey(
        session,
        bot.id,
        config.owners,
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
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
    .command("memory [scope:text]", "查看长期记忆（team / bot / room / all）")
    .action(async ({ session }, scopeArg) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      if (!ctx.megrezMemory) return "Memory service is disabled.";
      const bot = resolveCommandBot(session);
      const { isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
        config.owners,
      );
      const arg = (scopeArg ?? "").trim().toLowerCase();
      if (isGroup && (arg === "user" || arg === "all")) {
        return "群聊中禁止查看个人用户记忆（user）。请使用 /memory、/memory team 或 /memory room。";
      }
      const includeAll = arg === "all";
      const scopeFilter =
        arg === "team" || arg === "user" || arg === "bot" || arg === "room"
          ? arg
          : undefined;
      const snap = ctx.megrezMemory.inspectMemory({
        botId: isGroup || includeAll || (scopeFilter && scopeFilter !== "bot") ? undefined : bot.id,
        roomId: isGroup ? roomId : undefined,
        scopeFilter,
        includeAll,
      });
      const visible = isGroup
        ? snap.entries.filter((e) => e.scope !== "user")
        : snap.entries;
      const label = scopeFilter ?? (includeAll ? "all scopes" : isGroup ? `room:${roomId}` : `bot:${bot.id}`);
      const lines = [
        `Memory (${label}, active=${snap.stats.activeEntries}, topics=${snap.stats.topicEntries}, retired=${snap.stats.retiredEntries}, v=${snap.stats.versionSeq})`,
      ];
      if (visible.length === 0) {
        lines.push("No long-term memories yet. Say \"记住：...\" to save a durable preference or fact.");
      } else {
        for (const e of visible) {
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id, config.owners);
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
    if (!isOwner(config.owners, session.platform, session.userId)) {
      return "仅管理员可执行该命令。";
    }
    const bot = resolveCommandBot(session);
    const { lifelineKey, isGroup, roomId } = resolveLifelineKey(session, bot.id, config.owners);
    if (ctx.lifeline.isBusy(lifelineKey)) {
      return "Bot is currently busy. Wait for it to finish or send /stop first.";
    }
    const next = await ctx.lifeline.startNewPart(lifelineKey, {
      bot,
      withHandoff,
      isOwner: true,
      reason: "manual",
      isGroup,
      roomId,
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      if (!text?.trim()) return "Usage: /steer <message>";
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id, config.owners);
      const res = await ctx.lifeline.steer(lifelineKey, text.trim(), {
        platform: session.platform,
        channelId: session.channelId ?? "",
        userId: session.userId,
      });
      return res.accepted
        ? `Steered message into active turn${res.messageId ? ` (#${res.messageId.slice(0, 8)})` : ""}.`
        : "No active turn right now — send your message directly.";
    });

  ctx
    .command("resume", "继续上次中断的回合")
    .action(async ({ session }) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey, isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
        config.owners,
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
        userId: session.userId,
        userName: session.username,
        isOwner: true,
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id, config.owners);
      const res = await ctx.lifeline.stopTurn(lifelineKey);
      return res.cancelled ? "Stopped active turn." : "Nothing is running.";
    });

  ctx
    .command("compact [focus:text]", "手动原地压缩当前段上下文")
    .action(async ({ session }, focus) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { lifelineKey } = resolveLifelineKey(session, bot.id, config.owners);
      return await ctx.lifeline.compact(lifelineKey, focus);
    });

  ctx
    .command("tools", "查看当前引擎的可用工具")
    .action(async ({ session }) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
        return "仅管理员可执行该命令。";
      }
      const bot = resolveCommandBot(session);
      const { isGroup } = resolveLifelineKey(session, bot.id, config.owners);
      const tools = await ctx.lifeline.engineForBot(bot).listTools(toolAccess({
        bot, isGroup, isOwner: true, isMainBot: ctx.team?.isMainBot(bot.id),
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
      if (!isOwner(config.owners, session.platform, session.userId)) {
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
    .action(({ session }) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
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
    .action(({ session }) => {
      if (!session) return;
      if (!isOwner(config.owners, session.platform, session.userId)) {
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
      if (ext.megrezSuppressTurn) return;

      const route = resolveMessageRoute(ctx, session);
      if (
        !isDirect &&
        groupPolicy === "mention" &&
        !session.stripped?.appel &&
        !session.stripped?.atSelf &&
        !ext.megrezBypassMention &&
        !route.quotedSelf &&
        !route.addressedByName
      ) return;

      const bot = route.bot ?? { id: "chief", name: "Chief", role: "Assistant" };
      const { messageText } = route;
      const images = await extractSessionImages(ctx, session);
      if (!messageText && images.length === 0 && !session.quote?.content) return;

      const { lifelineKey, isGroup, roomId } = resolveLifelineKey(
        session,
        bot.id,
        config.owners,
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
      const senderIsOwner = isExplicitOwner(
        config.owners,
        session.platform,
        session.userId,
      );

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
        const res = await ctx.lifeline.sendTurn({
          lifelineKey,
          bot,
          isMainBot: ctx.team?.isMainBot(bot.id),
          isGroup,
          roomId,
          platform: session.platform,
          channelId: session.channelId ?? session.guildId ?? session.userId ?? "unknown",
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
        });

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
