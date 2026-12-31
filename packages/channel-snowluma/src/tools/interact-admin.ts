import { existsSync } from "node:fs";
import path from "node:path";

import { expandHomePath } from "@megrez/core";
import type { JsonObject, MessageSegment, SnowLumaAction } from "@snowluma/sdk";
import { localFile } from "@snowluma/sdk/node";

import {
  clip,
  optionalBool,
  optionalStr,
  parseMessageId,
  parsePositiveId,
  type SnowLumaToolDeps,
} from "./shared.js";

export async function registerInteractAndAdminTools(
  deps: SnowLumaToolDeps,
  opts: { enableRawTool?: boolean } = {},
): Promise<void> {
  const { ctx, pickBot, resolveGroupId, resolveUserId, denyIfNotOwner } = deps;

  // ── 6. qq_interact: Reactions, Faces, Poke, Profile Like, AI Voice, Merged Forwards ──
  await ctx.agentTools.registerTool<{
    action: string;
    group_id?: string;
    user_id?: string;
    message_id?: string;
    emoji_id?: string;
    query?: string;
    times?: number;
    character?: string;
    text?: string;
    chat_type?: number;
    nodes?: Array<{ name?: string; uin?: string; text: string }>;
    source?: string;
    summary?: string;
    prompt?: string;
    self_id?: string;
  }>(
    {
      name: "qq_interact",
      capability: "channel-social",
      description:
        "Expressive QQ group & social interactions via SnowLuma: react/unreact/get_reacts (emoji reactions), search_faces (look up QQ emoji_id by keyword), poke (戳一戳), send_like (点赞名片), ai_characters (list QQ AI voice characters), send_ai_voice (speak via QQ AI voice), send_forward (send merged chat record card), forward_single (forward a single message).",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false },
      promptSnippet:
        "QQ emoji reactions, face search, poke, profile likes, AI voice messages, and merged forward cards.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "react",
              "unreact",
              "get_reacts",
              "search_faces",
              "poke",
              "send_like",
              "ai_characters",
              "send_ai_voice",
              "send_forward",
              "forward_single",
            ],
          },
          group_id: { type: "string", description: "Defaults to current QQ group." },
          user_id: { type: "string", description: "Target QQ user ID (for poke, send_like, private forward)." },
          message_id: { type: "string", description: "Message ID for react/unreact/get_reacts/forward_single." },
          emoji_id: { type: "string", description: "QQ emoji/face ID (e.g. '424', '76', '128077')." },
          query: { type: "string", description: "Chinese/English keyword for search_faces (e.g. '赞', '笑', '心')." },
          times: { type: "integer", description: "Number of profile likes (1-10) for send_like." },
          character: { type: "string", description: "AI voice character_id from ai_characters." },
          text: { type: "string", description: "Spoken text for send_ai_voice." },
          chat_type: { type: "integer", description: "Optional chat_type for AI voice (default 1)." },
          nodes: {
            type: "array",
            description: "Entries for send_forward: [{ name?, uin?, text }].",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                uin: { type: "string" },
                text: { type: "string" },
              },
              required: ["text"],
            },
          },
          source: { type: "string", description: "Optional card header title for send_forward." },
          summary: { type: "string", description: "Optional card footer summary for send_forward." },
          prompt: { type: "string", description: "Optional chat-list brief for send_forward." },
          self_id: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const act = (optionalStr(args.action) ?? "").toLowerCase();
          const gid = resolveGroupId(args.group_id, tctx);
          const uid = resolveUserId(args.user_id, tctx);

          if (act === "react" || act === "unreact") {
            const mid = parseMessageId(args.message_id);
            const emojiId = optionalStr(args.emoji_id);
            if (mid === null || !emojiId) {
              return { text: "Valid message_id and emoji_id are required.", isError: true };
            }
            const isSet = act === "react";
            await bot.api.setMsgEmojiLike(mid, emojiId, isSet);
            return { text: `${isSet ? "Added" : "Removed"} emoji ${emojiId} on message #${mid}.` };
          }

          if (act === "get_reacts") {
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            const res = await bot.api.raw("get_msg_emoji_likes", { message_id: mid });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          if (act === "search_faces") {
            const q = optionalStr(args.query);
            if (!q) return { text: "query is required for search_faces.", isError: true };
            const res = await bot.api.searchSysFaces(q);
            return { text: clip(JSON.stringify(res, null, 2), 4000) };
          }

          if (act === "poke") {
            const targetUid = parsePositiveId(args.user_id) ?? uid;
            if (targetUid === null) return { text: "Valid user_id is required.", isError: true };
            if (gid !== null) {
              await bot.api.groupPoke(gid, targetUid);
              return { text: `Poked QQ ${targetUid} in group ${gid}.` };
            }
            if (!tctx.isOwner) {
              return { text: "Permission denied: private friend poke requires role:owner.", isError: true };
            }
            await bot.api.friendPoke(targetUid);
            return { text: `Poked QQ friend ${targetUid}.` };
          }

          if (act === "send_like") {
            if (!tctx.isOwner) {
              return { text: "Permission denied: send_like requires role:owner.", isError: true };
            }
            const targetUid = parsePositiveId(args.user_id) ?? uid;
            if (targetUid === null) return { text: "Valid user_id is required.", isError: true };
            const times = Math.min(Math.max(Number(args.times) || 1, 1), 10);
            await bot.api.sendLike(targetUid, times);
            return { text: `Sent ${times} profile like(s) to QQ ${targetUid}.` };
          }

          if (act === "ai_characters") {
            if (gid === null) return { text: "group_id is required.", isError: true };
            const res = await bot.api.raw("get_ai_characters", {
              group_id: gid,
              ...(typeof args.chat_type === "number" ? { chat_type: args.chat_type } : {}),
            });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          if (act === "send_ai_voice") {
            if (gid === null) return { text: "group_id is required.", isError: true };
            const character = optionalStr(args.character);
            const text = optionalStr(args.text);
            if (!character || !text) {
              return { text: "character and text are required for send_ai_voice.", isError: true };
            }
            const res = await bot.api.raw("send_group_ai_record", {
              group_id: gid,
              character,
              text,
              ...(typeof args.chat_type === "number" ? { chat_type: args.chat_type } : {}),
            });
            return { text: `Sent AI voice in group ${gid}: ${JSON.stringify(res ?? { ok: true })}` };
          }

          if (act === "send_forward") {
            const rawNodes = Array.isArray(args.nodes) ? args.nodes : [];
            if (rawNodes.length === 0) {
              return { text: "nodes (non-empty array of { name?, uin?, text }) is required.", isError: true };
            }
            const defaultName = bot.user?.name || "Megrez";
            const defaultUin = bot.selfId || "10000";
            const formatted = rawNodes
              .filter((n) => n && typeof n.text === "string" && n.text.trim())
              .map((n) => ({
                type: "node",
                data: {
                  name: optionalStr(n.name) ?? defaultName,
                  uin: optionalStr(n.uin) ?? defaultUin,
                  content: [{ type: "text", data: { text: n.text } }] as MessageSegment[],
                },
              }));
            if (formatted.length === 0) {
              return { text: "At least one node with non-empty text is required.", isError: true };
            }
            const previewFields: JsonObject = {};
            if (optionalStr(args.source)) previewFields.source = optionalStr(args.source)!;
            if (optionalStr(args.summary)) previewFields.summary = optionalStr(args.summary)!;
            if (optionalStr(args.prompt)) previewFields.prompt = optionalStr(args.prompt)!;

            if (gid !== null) {
              const res = await bot.api.raw("send_group_forward_msg", {
                group_id: gid,
                messages: formatted as unknown as JsonObject[],
                ...previewFields,
              });
              return { text: `Sent merged forward (${formatted.length} entries) to group ${gid}: ${JSON.stringify(res ?? {})}` };
            }
            if (uid !== null) {
              if (!tctx.isOwner) {
                return { text: "Permission denied: private send_forward requires role:owner.", isError: true };
              }
              const res = await bot.api.raw("send_private_forward_msg", {
                user_id: uid,
                messages: formatted as unknown as JsonObject[],
                ...previewFields,
              });
              return { text: `Sent merged forward (${formatted.length} entries) to QQ ${uid}: ${JSON.stringify(res ?? {})}` };
            }
            return { text: "Provide group_id or user_id for send_forward.", isError: true };
          }

          if (act === "forward_single") {
            if (!tctx.isOwner) {
              return { text: "Permission denied: forward_single requires role:owner.", isError: true };
            }
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            if (gid !== null) {
              const res = await bot.api.raw("forward_group_single_msg", {
                group_id: gid,
                message_id: mid,
              });
              return { text: `Forwarded message #${mid} to group ${gid}: ${JSON.stringify(res ?? { ok: true })}` };
            }
            if (uid !== null) {
              const res = await bot.api.raw("forward_friend_single_msg", {
                user_id: uid,
                message_id: mid,
              });
              return { text: `Forwarded message #${mid} to QQ ${uid}: ${JSON.stringify(res ?? { ok: true })}` };
            }
            return { text: "Provide target group_id or user_id.", isError: true };
          }

          return { text: `Unsupported qq_interact action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── 7. qq_group_admin: Group Governance & Moderation (STRICTLY role:owner ONLY) ──
  await ctx.agentTools.registerTool<{
    action: string;
    group_id?: string;
    user_id?: string;
    message_id?: string;
    duration?: number;
    enable?: boolean;
    reject_add_request?: boolean;
    card?: string;
    special_title?: string;
    group_name?: string;
    flag?: string;
    sub_type?: string;
    reason?: string;
    policy?: string;
    visible?: boolean;
    allow_member_upload_album?: boolean;
    allow_member_temporary_session?: boolean;
    allow_member_create_group?: boolean;
    self_id?: string;
  }>(
    {
      name: "qq_group_admin",
      capability: "channel-admin",
      description:
        "QQ group moderation & administration (STRICTLY role:owner only): ban (mute/unmute), whole_ban (全员禁言), kick, set_card (改群名片), set_title (专属头衔), set_name (改群名), set_admin, recall (撤回消息), approve_request/reject_request (处理加群申请), set_invite_policy, set_history_visible, set_member_permissions.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false, destructiveHint: true },
      promptSnippet:
        "QQ group moderation & admin actions (ban/kick/recall/card/title/admin/requests). Strictly role:owner only.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "ban",
              "whole_ban",
              "kick",
              "set_card",
              "set_title",
              "set_name",
              "set_admin",
              "recall",
              "approve_request",
              "reject_request",
              "set_invite_policy",
              "set_history_visible",
              "set_member_permissions",
            ],
          },
          group_id: { type: "string", description: "Defaults to current QQ group." },
          user_id: { type: "string", description: "Target member QQ ID." },
          message_id: { type: "string", description: "Message ID for recall." },
          duration: {
            type: "integer",
            description: "Mute duration in seconds for ban (0 = unban, default 600).",
          },
          enable: { type: "boolean", description: "Toggle for whole_ban / set_admin." },
          reject_add_request: { type: "boolean", description: "For kick: block re-joining." },
          card: { type: "string", description: "New group card (empty string clears) for set_card." },
          special_title: { type: "string", description: "Special title for set_title (group owner account only)." },
          group_name: { type: "string", description: "New group name for set_name." },
          flag: { type: "string", description: "Join request flag (from qq_group_info system_msgs)." },
          sub_type: { type: "string", enum: ["add", "invite"], description: "Request sub_type (default 'add')." },
          reason: { type: "string", description: "Optional rejection reason for reject_request." },
          policy: {
            type: "string",
            enum: ["disabled", "require_approval", "no_approval", "no_approval_under_100"],
            description: "Invite policy for set_invite_policy.",
          },
          visible: { type: "boolean", description: "For set_history_visible." },
          allow_member_upload_album: { type: "boolean" },
          allow_member_temporary_session: { type: "boolean" },
          allow_member_create_group: { type: "boolean" },
          self_id: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        const act = (optionalStr(args.action) ?? "").toLowerCase();
        const denied = denyIfNotOwner(tctx, `qq_group_admin.${act}`);
        if (denied) return denied;

        try {
          const bot = pickBot(args.self_id);

          if (act === "recall") {
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            await bot.api.deleteMessage(mid);
            return { text: `Recalled message #${mid}.` };
          }

          if (act === "approve_request" || act === "reject_request") {
            const flag = optionalStr(args.flag);
            if (!flag) return { text: "flag is required (get it from qq_group_info system_msgs).", isError: true };
            const sub = optionalStr(args.sub_type) === "invite" ? "invite" : "add";
            const approve = act === "approve_request";
            await bot.api.setGroupAddRequest(flag, {
              subType: sub,
              approve,
              reason: optionalStr(args.reason),
            });
            return { text: `${approve ? "Approved" : "Rejected"} group ${sub} request (${flag}).` };
          }

          const gid = resolveGroupId(args.group_id, tctx);
          if (gid === null) return { text: "group_id is required.", isError: true };

          if (act === "ban") {
            const uid = parsePositiveId(args.user_id);
            if (uid === null) return { text: "user_id is required.", isError: true };
            const dur =
              typeof args.duration === "number" && Number.isFinite(args.duration)
                ? Math.max(0, Math.trunc(args.duration))
                : 600;
            await bot.api.setGroupBan(gid, uid, dur);
            return {
              text:
                dur === 0
                  ? `Unmuted QQ ${uid} in group ${gid}.`
                  : `Muted QQ ${uid} in group ${gid} for ${dur}s.`,
            };
          }

          if (act === "whole_ban") {
            const enable = optionalBool(args.enable);
            if (enable === undefined) return { text: "enable (true/false) is required.", isError: true };
            await bot.api.setGroupWholeBan(gid, enable);
            return { text: `${enable ? "Enabled" : "Disabled"} whole-group mute in group ${gid}.` };
          }

          if (act === "kick") {
            const uid = parsePositiveId(args.user_id);
            if (uid === null) return { text: "user_id is required.", isError: true };
            await bot.api.setGroupKick(gid, uid, {
              rejectAddRequest: optionalBool(args.reject_add_request) ?? false,
            });
            return { text: `Kicked QQ ${uid} from group ${gid}.` };
          }

          if (act === "set_card") {
            const uid = parsePositiveId(args.user_id);
            if (uid === null) return { text: "user_id is required.", isError: true };
            const card = typeof args.card === "string" ? args.card : "";
            await bot.api.setGroupCard(gid, uid, card);
            return { text: `Updated group card for QQ ${uid} in group ${gid} to "${card}".` };
          }

          if (act === "set_title") {
            const uid = parsePositiveId(args.user_id);
            if (uid === null) return { text: "user_id is required.", isError: true };
            const title = typeof args.special_title === "string" ? args.special_title : "";
            await bot.api.setGroupSpecialTitle(gid, uid, title);
            return { text: `Updated special title for QQ ${uid} in group ${gid} to "${title}".` };
          }

          if (act === "set_name") {
            const name = optionalStr(args.group_name);
            if (!name) return { text: "group_name is required.", isError: true };
            await bot.api.setGroupName(gid, name);
            return { text: `Renamed group ${gid} to "${name}".` };
          }

          if (act === "set_admin") {
            const uid = parsePositiveId(args.user_id);
            const enable = optionalBool(args.enable);
            if (uid === null || enable === undefined) {
              return { text: "user_id and enable (true/false) are required.", isError: true };
            }
            await bot.api.setGroupAdmin(gid, uid, enable);
            return {
              text: `${enable ? "Granted" : "Revoked"} admin role for QQ ${uid} in group ${gid}.`,
            };
          }

          if (act === "set_invite_policy") {
            const policy = optionalStr(args.policy);
            if (
              policy !== "disabled" &&
              policy !== "require_approval" &&
              policy !== "no_approval" &&
              policy !== "no_approval_under_100"
            ) {
              return {
                text: "policy must be one of disabled | require_approval | no_approval | no_approval_under_100.",
                isError: true,
              };
            }
            await bot.api.raw("set_group_member_invite_policy", {
              group_id: gid,
              policy,
            });
            return { text: `Set group ${gid} invite policy to "${policy}".` };
          }

          if (act === "set_history_visible") {
            const visible = optionalBool(args.visible);
            if (visible === undefined) return { text: "visible (true/false) is required.", isError: true };
            await bot.api.raw("set_group_new_member_history_visibility", {
              group_id: gid,
              visible,
            });
            return { text: `Set group ${gid} new-member history visibility to ${visible}.` };
          }

          if (act === "set_member_permissions") {
            const body: JsonObject = { group_id: gid };
            const u = optionalBool(args.allow_member_upload_album);
            const t = optionalBool(args.allow_member_temporary_session);
            const c = optionalBool(args.allow_member_create_group);
            if (u !== undefined) body.allow_member_upload_album = u;
            if (t !== undefined) body.allow_member_temporary_session = t;
            if (c !== undefined) body.allow_member_create_group = c;
            if (Object.keys(body).length === 1) {
              return {
                text: "Specify at least one of allow_member_upload_album, allow_member_temporary_session, allow_member_create_group.",
                isError: true,
              };
            }
            await bot.api.raw("set_group_member_permissions", body as never);
            return { text: `Updated member permissions for group ${gid}.` };
          }

          return { text: `Unsupported qq_group_admin action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── 8. qq_send_media: Native chunked Stream Upload of local media/files ──
  await ctx.agentTools.registerTool<{
    file_path: string;
    kind?: "file" | "image" | "video" | "record";
    group_id?: string;
    user_id?: string;
    name?: string;
    folder_id?: string;
    self_id?: string;
  }>(
    {
      name: "qq_send_media",
      capability: "host",
      description:
        "Upload and send a local file, image, video, or audio to a QQ group or friend using SnowLuma's native chunked Stream Upload.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false },
      promptSnippet: "Stream-upload and send a local file/image/video/audio to QQ via SnowLuma.",
      parameters: {
        type: "object",
        properties: {
          file_path: { type: "string", description: "Local file path to upload." },
          kind: {
            type: "string",
            enum: ["file", "image", "video", "record"],
            description: "Media type (default 'file').",
          },
          group_id: { type: "string" },
          user_id: { type: "string" },
          name: { type: "string", description: "Display filename (for kind='file')." },
          folder_id: { type: "string", description: "Optional group folder ID (for kind='file' in a group)." },
          self_id: { type: "string" },
        },
        required: ["file_path"],
      },
      execute: async (args, tctx) => {
        const denied = denyIfNotOwner(tctx, "qq_send_media");
        if (denied) return denied;
        if (tctx.isGroup && !tctx.allowHostToolsInGroup) {
          return {
            text: "Permission denied: uploading arbitrary local host files from a group chat is disabled for security. Use private 1:1 DM or CLI.",
            isError: true,
          };
        }
        try {
          const bot = pickBot(args.self_id);
          const rawPath = optionalStr(args.file_path);
          if (!rawPath) return { text: "file_path is required.", isError: true };
          const abs = path.resolve(expandHomePath(rawPath));
          if (!existsSync(abs)) return { text: `File not found: ${abs}`, isError: true };
          const kind = (optionalStr(args.kind) ?? "file").toLowerCase();
          const gid = resolveGroupId(args.group_id, tctx);
          const uid = resolveUserId(args.user_id, tctx);
          if (gid === null && uid === null) {
            return { text: "Provide group_id or user_id.", isError: true };
          }

          const src = await localFile(abs);
          const displayName = optionalStr(args.name) ?? path.basename(abs);
          if (kind === "image") {
            const res =
              gid !== null
                ? await bot.api.sendGroupImage(gid, src)
                : await bot.api.sendPrivateImage(uid!, src);
            return { text: `Sent image ${displayName} (message_id=${res.message_id}).` };
          }
          if (kind === "video") {
            const res =
              gid !== null
                ? await bot.api.sendGroupVideo(gid, src)
                : await bot.api.sendPrivateVideo(uid!, src);
            return { text: `Sent video ${displayName} (message_id=${res.message_id}).` };
          }
          if (kind === "record") {
            const res =
              gid !== null
                ? await bot.api.sendGroupRecord(gid, src)
                : await bot.api.sendPrivateRecord(uid!, src);
            return { text: `Sent audio ${displayName} (message_id=${res.message_id}).` };
          }
          const res =
            gid !== null
              ? await bot.api.sendGroupFile(gid, src, {
                  name: displayName,
                  folderId: optionalStr(args.folder_id),
                })
              : await bot.api.sendPrivateFile(uid!, src, { name: displayName });
          return { text: `Uploaded & sent file ${displayName} (file_id=${res.file_id ?? "ok"}).` };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── Optional 9. qq_raw_action (Owner only, opt-in via enableRawTool: true) ──
  if (opts.enableRawTool) {
    await ctx.agentTools.registerTool<{
      action: string;
      params?: Record<string, unknown>;
      self_id?: string;
    }>(
      {
        name: "qq_raw_action",
        capability: "host",
        description:
          "Invoke any SnowLuma extended OneBot/QZone/FlashFile action directly. Strictly role:owner only.",
        exposure: "direct",
      defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Invoke any raw SnowLuma action (role:owner only).",
        parameters: {
          type: "object",
          properties: {
            action: { type: "string" },
            params: { type: "object" },
            self_id: { type: "string" },
          },
          required: ["action"],
        },
        execute: async (args, tctx) => {
          const denied = denyIfNotOwner(tctx, "qq_raw_action");
          if (denied) return denied;
          try {
            const bot = pickBot(args.self_id);
            const act = optionalStr(args.action);
            if (!act) return { text: "action is required.", isError: true };
            const data = await bot.api.raw(
              act as SnowLumaAction,
              (args.params ?? {}) as JsonObject,
            );
            return { text: clip(JSON.stringify(data ?? null, null, 2)) };
          } catch (err) {
            return { text: err instanceof Error ? err.message : String(err), isError: true };
          }
        },
      },
      ctx,
    );
  }
}
