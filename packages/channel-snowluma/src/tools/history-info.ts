import {
  asArr,
  asObj,
  clip,
  formatOneBotMessage,
  formatShortTime,
  optionalBool,
  optionalStr,
  parseMessageId,
  parsePositiveId,
  type SnowLumaToolDeps,
} from "./shared.js";

export async function registerHistoryAndInfoTools(
  deps: SnowLumaToolDeps,
): Promise<void> {
  const { ctx, pickBot, resolveGroupId, resolveUserId } = deps;

  // ── 1. qq_history: Context, forward expansion, OCR, voice-to-text, mark read ──
  await ctx.agentTools.registerTool<{
    action?: string;
    group_id?: string;
    user_id?: string;
    message_id?: string;
    forward_id?: string;
    image?: string;
    count?: number;
    reverse_order?: boolean;
    self_id?: string;
  }>(
    {
      name: "qq_history",
      capability: "channel-social",
      description:
        "Read QQ chat context & decode media via SnowLuma: group_history, friend_history, get_msg, get_forward (expand merged forward chat records), voice_to_text (transcribe voice message), ocr_image, or mark_read.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: true, idempotentHint: true },
      promptSnippet:
        "Read QQ group/DM history, expand merged forward messages, OCR images, or transcribe voice messages.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "group_history",
              "friend_history",
              "get_msg",
              "get_forward",
              "voice_to_text",
              "ocr_image",
              "mark_read",
            ],
            description:
              "Action to perform. Defaults to 'group_history' in group chat (or when group_id is given), else 'friend_history'.",
          },
          group_id: {
            type: "string",
            description: "Target QQ group ID (defaults to current QQ group).",
          },
          user_id: {
            type: "string",
            description: "Target QQ user ID (for friend_history or DM mark_read).",
          },
          message_id: {
            type: "string",
            description:
              "Message ID for get_msg, voice_to_text, mark_read, or pagination anchor for history.",
          },
          forward_id: {
            type: "string",
            description: "Forward message res_id/id from '[forward id=...]' for get_forward.",
          },
          image: {
            type: "string",
            description: "Image URL or QQ image file identifier for ocr_image.",
          },
          count: {
            type: "integer",
            description: "Messages to fetch (default 15, max 50).",
          },
          reverse_order: {
            type: "boolean",
            description: "When message_id anchor is given: true=older (default), false=newer.",
          },
          self_id: { type: "string" },
        },
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const gid = resolveGroupId(args.group_id, tctx);
          const uid = resolveUserId(args.user_id, tctx);
          const act = (
            optionalStr(args.action) ??
            (gid !== null ? "group_history" : "friend_history")
          ).toLowerCase();

          if (act === "group_history") {
            if (gid === null) {
              return { text: "group_id is required for group_history.", isError: true };
            }
            const count = Math.min(Math.max(Number(args.count) || 15, 1), 50);
            const anchor = parseMessageId(args.message_id);
            const res = await bot.api.getGroupMessageHistory({
              group_id: gid,
              count,
              ...(anchor !== null ? { message_id: anchor } : {}),
              ...(optionalBool(args.reverse_order) !== undefined
                ? { reverse_order: optionalBool(args.reverse_order) }
                : {}),
            });
            const msgs = res.messages ?? [];
            if (msgs.length === 0) return { text: `No recent messages in QQ group ${gid}.` };
            return { text: clip(msgs.map(formatOneBotMessage).join("\n")) };
          }

          if (act === "friend_history") {
            if (!tctx.isOwner) {
              return {
                text: "Permission denied: reading private QQ DM history requires role:owner.",
                isError: true,
              };
            }
            if (uid === null) {
              return { text: "user_id is required for friend_history.", isError: true };
            }
            const count = Math.min(Math.max(Number(args.count) || 15, 1), 50);
            const anchor = parseMessageId(args.message_id);
            const res = await bot.api.getFriendMessageHistory({
              user_id: uid,
              count,
              ...(anchor !== null ? { message_id: anchor } : {}),
              ...(optionalBool(args.reverse_order) !== undefined
                ? { reverse_order: optionalBool(args.reverse_order) }
                : {}),
            });
            const msgs = res.messages ?? [];
            if (msgs.length === 0) return { text: `No recent private messages with QQ ${uid}.` };
            return { text: clip(msgs.map(formatOneBotMessage).join("\n")) };
          }

          if (act === "get_msg") {
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            const msg = await bot.api.getMessage(mid);
            if (!tctx.isOwner) {
              const msgObj = asObj(msg);
              const msgGroupId = parsePositiveId(msgObj.group_id);
              if (msgGroupId === null || msgGroupId !== gid) {
                return {
                  text: "Permission denied: cannot inspect messages outside the current QQ group.",
                  isError: true,
                };
              }
            }
            return { text: `${formatOneBotMessage(msg)}\n\nRaw: ${clip(JSON.stringify(msg, null, 2), 2000)}` };
          }

          if (act === "get_forward") {
            const fid = optionalStr(args.forward_id);
            const mid = parseMessageId(args.message_id);
            if (!fid && mid === null) {
              return { text: "Provide forward_id or message_id for get_forward.", isError: true };
            }
            const res = await bot.api.getForwardMessage({
              ...(fid ? { id: fid } : {}),
              ...(mid !== null ? { message_id: mid } : {}),
            });
            const msgs = asArr(asObj(res).messages);
            if (msgs.length === 0) return { text: "Forward record is empty." };
            return {
              text: clip(
                `Forward message (${msgs.length} entries):\n` +
                  msgs.map(formatOneBotMessage).join("\n"),
              ),
            };
          }

          if (act === "voice_to_text") {
            const mid = parseMessageId(args.message_id);
            if (mid === null) {
              return { text: "Valid message_id of the voice message is required.", isError: true };
            }
            const res = await bot.api.raw("get_ptt_text", { message_id: mid });
            return { text: clip(JSON.stringify(res, null, 2), 4000) };
          }

          if (act === "ocr_image") {
            const img = optionalStr(args.image);
            if (!img) return { text: "image URL or file id is required.", isError: true };
            const res = await bot.api.raw("ocr_image", { image: img });
            return { text: clip(JSON.stringify(res, null, 2), 4000) };
          }

          if (act === "mark_read") {
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            if (gid !== null) {
              await bot.api.markGroupMessageAsRead(mid, gid);
              return { text: `Marked group ${gid} message #${mid} as read.` };
            }
            if (uid !== null) {
              await bot.api.markPrivateMessageAsRead(mid, uid);
              return { text: `Marked private chat ${uid} message #${mid} as read.` };
            }
            await bot.api.markMessageAsRead(mid);
            return { text: `Marked message #${mid} as read.` };
          }

          return { text: `Unsupported qq_history action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── 2. qq_group_info: Rich read-only QQ group intelligence ──
  await ctx.agentTools.registerTool<{
    action?: string;
    group_id?: string;
    user_id?: string;
    query?: string;
    role_filter?: string;
    honor_type?: string;
    only_pending?: boolean;
    no_cache?: boolean;
    limit?: number;
    self_id?: string;
  }>(
    {
      name: "qq_group_info",
      capability: "channel-social",
      description:
        "Inspect QQ groups via SnowLuma: list joined groups, rich group info, filterable members list, member_info, honor (龙王/群聊之火/快乐源泉等), shut_list (muted members), at_all_remain, signed_list (群打卡), share_link, system_msgs (join requests & invites with flag), and admin_settings.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: true, idempotentHint: true },
      promptSnippet:
        "Inspect QQ groups, members, honors (龙王等), muted list, check-ins, share link, and join requests.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "list",
              "info",
              "members",
              "member_info",
              "honor",
              "shut_list",
              "at_all_remain",
              "signed_list",
              "share_link",
              "system_msgs",
              "admin_settings",
            ],
            description: "Default 'list' (or 'info' if group_id is provided).",
          },
          group_id: {
            type: "string",
            description: "Target QQ group ID (defaults to current QQ group).",
          },
          user_id: { type: "string", description: "Target QQ user ID for member_info." },
          query: {
            type: "string",
            description: "Optional keyword to filter members by card, nickname, title, or QQ.",
          },
          role_filter: {
            type: "string",
            enum: ["owner", "admin", "member"],
            description: "Optional role filter for members.",
          },
          honor_type: {
            type: "string",
            enum: ["all", "talkative", "performer", "legend", "strong_newbie", "emotion"],
            description: "Honor category for 'honor' (default 'all').",
          },
          only_pending: {
            type: "boolean",
            description: "For system_msgs: only show unhandled join requests (default true).",
          },
          no_cache: { type: "boolean" },
          limit: {
            type: "integer",
            description: "Max entries returned for members/system_msgs (default 60, max 200).",
          },
          self_id: { type: "string" },
        },
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const gid = resolveGroupId(args.group_id, tctx);
          const act = (
            optionalStr(args.action) ?? (parsePositiveId(args.group_id) ? "info" : "list")
          ).toLowerCase();
          const noCache = optionalBool(args.no_cache) ?? false;

          if (act === "list") {
            if (!tctx.isOwner) {
              return {
                text: "Permission denied: listing all joined QQ groups requires role:owner.",
                isError: true,
              };
            }
            const list = await bot.api.getGroupList({ noCache });
            if (!list?.length) return { text: "No QQ groups joined." };
            return {
              text: clip(
                list
                  .map(
                    (g) =>
                      `- ${g.group_name} (id=${g.group_id}, members=${g.member_count ?? "?"}/${g.max_member_count ?? "?"})`,
                  )
                  .join("\n"),
              ),
            };
          }

          if (act === "system_msgs") {
            if (!tctx.isOwner) {
              return {
                text: "Permission denied: inspecting group join/invite system messages requires role:owner.",
                isError: true,
              };
            }
            const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
            const res = await bot.api.raw("get_group_system_msg", {
              ...(gid !== null ? { group_id: gid } : {}),
              only_pending: optionalBool(args.only_pending) ?? true,
              count: limit,
            });
            return { text: clip(JSON.stringify(res ?? [], null, 2)) };
          }

          if (gid === null) {
            return { text: `group_id is required for action "${act}".`, isError: true };
          }

          if (act === "info") {
            const [basic, detail] = await Promise.all([
              bot.api.getGroupInfo(gid, { noCache }),
              bot.api.getGroupInfoEx(gid, { noCache }).catch(() => null),
            ]);
            return {
              text: clip(
                JSON.stringify(detail ? { ...basic, ext: detail } : basic, null, 2),
              ),
            };
          }

          if (act === "members") {
            const members = (await bot.api.getGroupMemberList(gid, { noCache })) ?? [];
            const q = optionalStr(args.query)?.toLowerCase();
            const rf = optionalStr(args.role_filter)?.toLowerCase();
            const limit = Math.min(Math.max(Number(args.limit) || 60, 1), 200);
            const filtered = members.filter((raw) => {
              const m = asObj(raw);
              if (rf && String(m.role ?? "member").toLowerCase() !== rf) return false;
              if (q) {
                const hay = [m.card, m.nickname, m.title, m.user_id]
                  .map((v) => String(v ?? "").toLowerCase())
                  .join(" ");
                if (!hay.includes(q)) return false;
              }
              return true;
            });
            const lines = filtered.slice(0, limit).map((raw) => {
              const m = asObj(raw);
              const name = String(m.card || m.nickname || m.user_id);
              const nickExtra =
                m.card && m.nickname && m.card !== m.nickname
                  ? ` [${m.nickname}]`
                  : "";
              const title = m.title ? `, title=${m.title}` : "";
              const lvl = m.level ? `, lv${m.level}` : "";
              const last = m.last_sent_time ? `, last=${formatShortTime(m.last_sent_time)}` : "";
              const muted =
                typeof m.shut_up_timestamp === "number" &&
                m.shut_up_timestamp * 1000 > Date.now()
                  ? `, MUTED until ${formatShortTime(m.shut_up_timestamp)}`
                  : "";
              return `- ${name}${nickExtra} (id=${m.user_id}, role=${m.role ?? "member"}${lvl}${title}${last}${muted})`;
            });
            return {
              text: clip(
                `Group ${gid} members (${filtered.length} matched / ${members.length} total, showing ${lines.length}):\n` +
                  (lines.join("\n") || "(none)"),
              ),
            };
          }

          if (act === "member_info") {
            const uid = parsePositiveId(args.user_id);
            if (uid === null) return { text: "user_id is required.", isError: true };
            const m = await bot.api.getGroupMemberInfo(gid, uid, { noCache });
            return { text: clip(JSON.stringify(m, null, 2)) };
          }

          if (act === "honor") {
            const ht = optionalStr(args.honor_type) ?? "all";
            const honor = await bot.api.getGroupHonorInfo({
              group_id: gid,
              type: ht,
            });
            return { text: clip(JSON.stringify(honor, null, 2)) };
          }

          if (act === "shut_list") {
            const list = await bot.api.raw("get_group_shut_list", { group_id: gid });
            const arr = asArr(list);
            if (arr.length === 0) return { text: `No muted members in group ${gid}.` };
            return { text: clip(JSON.stringify(arr, null, 2)) };
          }

          if (act === "at_all_remain") {
            const res = await bot.api.raw("get_group_at_all_remain", { group_id: gid });
            return { text: JSON.stringify(res, null, 2) };
          }

          if (act === "signed_list") {
            const res = await bot.api.raw("get_group_signed_list", { group_id: gid });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          if (act === "share_link") {
            if (!tctx.isOwner) {
              return {
                text: "Permission denied: fetching group invite links requires role:owner.",
                isError: true,
              };
            }
            const res = await bot.api.raw("get_group_share_link", {
              group_id: gid,
              need_short_url: true,
            });
            return { text: JSON.stringify(res, null, 2) };
          }

          if (act === "admin_settings") {
            if (!tctx.isOwner) {
              return {
                text: "Permission denied: inspecting group admin settings requires role:owner.",
                isError: true,
              };
            }
            const res = await bot.api.raw("get_group_admin_settings", { group_id: gid });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          return { text: `Unsupported qq_group_info action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

}
