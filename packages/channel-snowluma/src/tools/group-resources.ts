import { existsSync } from "node:fs";
import path from "node:path";

import { expandHomePath } from "@megrez/core";
import { localFile } from "@snowluma/sdk/node";

import { coerceSegments, segmentsToKoishiElements } from "../segments.js";
import {
  asArr,
  asObj,
  clip,
  formatBytes,
  formatShortTime,
  formatTime,
  optionalBool,
  optionalStr,
  parseMessageId,
  type SnowLumaToolDeps,
} from "./shared.js";

export async function registerGroupResourceTools(
  deps: SnowLumaToolDeps,
): Promise<void> {
  const { ctx, pickBot, resolveGroupId, denyIfNotOwner } = deps;

  // ── 3. qq_group_content: Notices, Essence messages, Group Todos, Group Sign ──
  await ctx.agentTools.registerTool<{
    action: string;
    group_id?: string;
    message_id?: string;
    notice_id?: string;
    content?: string;
    image?: string;
    pinned?: boolean;
    send_to_new_members?: boolean;
    confirm_required?: boolean;
    self_id?: string;
  }>(
    {
      name: "qq_group_content",
      capability: "channel-social",
      description:
        "Manage QQ group announcements (notices/send_notice/del_notice), essence messages (essence_list/set_essence/del_essence), group todos (todo_list/set_todo/complete_todo/cancel_todo), and daily check-in (sign). Mutating actions require role:owner.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false },
      promptSnippet:
        "Read/manage QQ group notices, essence messages (精华), group todos (群待办), and daily group check-in (打卡).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "notices",
              "send_notice",
              "del_notice",
              "essence_list",
              "set_essence",
              "del_essence",
              "todo_list",
              "set_todo",
              "complete_todo",
              "cancel_todo",
              "sign",
            ],
          },
          group_id: { type: "string", description: "Defaults to current QQ group." },
          message_id: {
            type: "string",
            description: "Required for set_essence, del_essence, set_todo, complete_todo, cancel_todo.",
          },
          notice_id: {
            type: "string",
            description: "Notice ID (notice_id / fid) for del_notice.",
          },
          content: { type: "string", description: "Announcement body for send_notice." },
          image: { type: "string", description: "Optional image URL/path for send_notice." },
          pinned: { type: "boolean", description: "Pin announcement (send_notice)." },
          send_to_new_members: { type: "boolean", description: "Send to new members (send_notice)." },
          confirm_required: { type: "boolean", description: "Require member confirmation (send_notice)." },
          self_id: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const act = (optionalStr(args.action) ?? "").toLowerCase();
          const gid = resolveGroupId(args.group_id, tctx);

          // Essence actions only need message_id (no group_id required by OneBot)
          if (act === "set_essence" || act === "del_essence") {
            const denied = denyIfNotOwner(tctx, `qq_group_content.${act}`);
            if (denied) return denied;
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            if (act === "set_essence") {
              await bot.api.setEssenceMessage(mid);
              return { text: `Set message #${mid} as group essence (精华消息).` };
            }
            await bot.api.deleteEssenceMessage(mid);
            return { text: `Removed message #${mid} from group essence.` };
          }

          if (gid === null) {
            return { text: `group_id is required for "${act}".`, isError: true };
          }

          if (act === "notices") {
            const notices = await bot.api.getGroupNotice(gid);
            if (!notices?.length) return { text: `No announcements in group ${gid}.` };
            const lines = notices.slice(0, 20).map((raw) => {
              const n = asObj(raw);
              const msg = asObj(n.message);
              const text = String(msg.text ?? n.content ?? "").trim();
              const nid = n.notice_id ?? n.fid ?? "?";
              const ts = formatTime(n.publish_time ?? n.pubt);
              return `- [id=${nid}${ts ? ` · ${ts}` : ""} · by ${n.sender_id ?? "?"}] ${text.slice(0, 300)}`;
            });
            return { text: clip(lines.join("\n")) };
          }

          if (act === "send_notice") {
            const denied = denyIfNotOwner(tctx, "qq_group_content.send_notice");
            if (denied) return denied;
            const content = optionalStr(args.content);
            if (!content) return { text: "content is required for send_notice.", isError: true };
            const img = optionalStr(args.image);
            if (
              img &&
              tctx.isGroup &&
              !tctx.allowHostToolsInGroup &&
              !/^https?:\/\//i.test(img)
            ) {
              return {
                text: "Permission denied: local filesystem image paths in send_notice are disabled in group chats.",
                isError: true,
              };
            }
            await bot.api.sendGroupNotice(gid, content, {
              image: img,
              pinned: optionalBool(args.pinned) ? 1 : undefined,
              sendToNewMembers: optionalBool(args.send_to_new_members),
              confirmRequired: optionalBool(args.confirm_required) ? 1 : undefined,
            });
            return { text: `Published group announcement in group ${gid}.` };
          }

          if (act === "del_notice") {
            const denied = denyIfNotOwner(tctx, "qq_group_content.del_notice");
            if (denied) return denied;
            const nid = optionalStr(args.notice_id);
            if (!nid) return { text: "notice_id is required for del_notice.", isError: true };
            await bot.api.raw("_del_group_notice", {
              group_id: gid,
              notice_id: nid,
              fid: nid,
            });
            return { text: `Deleted notice ${nid} from group ${gid}.` };
          }

          if (act === "essence_list") {
            const list = await bot.api.getEssenceMessageList(gid);
            if (!list?.length) return { text: `No essence messages in group ${gid}.` };
            const lines = list.slice(0, 30).map((raw) => {
              const e = asObj(raw);
              const segs = coerceSegments(e.content);
              const parsed = segmentsToKoishiElements(segs);
              const ts = formatTime(e.sender_time ?? e.operator_time);
              return `- [#${e.message_id ?? "?"} · ${ts}] ${e.sender_nick ?? e.sender_id ?? "?"}: ${parsed.plainText || "(media)"} (set by ${e.operator_nick ?? e.operator_id ?? "?"})`;
            });
            return { text: clip(lines.join("\n")) };
          }

          if (act === "todo_list") {
            const list = await bot.api.raw("get_group_todo_list", { group_id: gid });
            const arr = asArr(list);
            if (arr.length === 0) return { text: `No active group todos in group ${gid}.` };
            return { text: clip(JSON.stringify(arr, null, 2)) };
          }

          if (act === "set_todo" || act === "complete_todo" || act === "cancel_todo") {
            const denied = denyIfNotOwner(tctx, `qq_group_content.${act}`);
            if (denied) return denied;
            const mid = parseMessageId(args.message_id);
            if (mid === null) return { text: "Valid message_id is required.", isError: true };
            const rpc =
              act === "set_todo"
                ? "set_group_todo"
                : act === "complete_todo"
                  ? "complete_group_todo"
                  : "cancel_group_todo";
            await bot.api.raw(rpc, { group_id: gid, message_id: mid });
            return { text: `Executed ${rpc} on message #${mid} in group ${gid}.` };
          }

          if (act === "sign") {
            await bot.api.raw("set_group_sign", { group_id: gid });
            return { text: `Checked in (群打卡) for group ${gid}.` };
          }

          return { text: `Unsupported qq_group_content action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── 4. qq_group_files: Group Files & Folders ──
  await ctx.agentTools.registerTool<{
    action: string;
    group_id?: string;
    folder_id?: string;
    file_id?: string;
    busid?: number;
    file_path?: string;
    name?: string;
    new_name?: string;
    parent_directory?: string;
    target_directory?: string;
    self_id?: string;
  }>(
    {
      name: "qq_group_files",
      capability: "channel-social",
      description:
        "Browse and manage QQ group shared files via SnowLuma: fs_info, list_root, list_folder, get_url, upload_local, create_folder, rename_file, move_file, delete_file, rename_folder, delete_folder. Mutating actions require role:owner.",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false },
      promptSnippet:
        "Browse QQ group shared files/folders, get download URLs, or manage files (Owner only for mutations).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "fs_info",
              "list_root",
              "list_folder",
              "get_url",
              "upload_local",
              "create_folder",
              "rename_file",
              "move_file",
              "delete_file",
              "rename_folder",
              "delete_folder",
            ],
          },
          group_id: { type: "string", description: "Defaults to current QQ group." },
          folder_id: { type: "string", description: "Folder ID for list_folder/upload_local/rename_folder/delete_folder." },
          file_id: { type: "string", description: "File ID for get_url/rename_file/move_file/delete_file." },
          busid: { type: "integer", description: "Optional busid for get_url." },
          file_path: { type: "string", description: "Local file path for upload_local." },
          name: { type: "string", description: "Folder name (create_folder) or display filename (upload_local)." },
          new_name: { type: "string", description: "New name for rename_file / rename_folder." },
          parent_directory: { type: "string", description: "Current parent directory (default '/') for rename_file/move_file." },
          target_directory: { type: "string", description: "Target directory for move_file." },
          self_id: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const act = (optionalStr(args.action) ?? "").toLowerCase();
          const gid = resolveGroupId(args.group_id, tctx);
          if (gid === null) return { text: "group_id is required.", isError: true };

          if (act === "fs_info") {
            const info = await bot.api.getGroupFileSystemInfo(gid);
            return { text: JSON.stringify(info, null, 2) };
          }

          if (act === "list_root" || act === "list_folder") {
            const folderId = optionalStr(args.folder_id) ?? "/";
            const data =
              act === "list_root"
                ? await bot.api.getGroupRootFiles(gid)
                : await bot.api.getGroupFilesByFolder(gid, folderId);
            const obj = asObj(data);
            const folders = asArr(obj.folders);
            const files = asArr(obj.files);
            const lines: string[] = [];
            if (folders.length > 0) {
              lines.push("Folders:");
              for (const raw of folders.slice(0, 50)) {
                const f = asObj(raw);
                lines.push(
                  `- [DIR] ${f.folder_name ?? "?"} (folder_id=${f.folder_id}, files=${f.total_file_count ?? "?"})`,
                );
              }
            }
            if (files.length > 0) {
              lines.push("Files:");
              for (const raw of files.slice(0, 60)) {
                const f = asObj(raw);
                lines.push(
                  `- ${f.file_name ?? "?"} (file_id=${f.file_id}, busid=${f.busid ?? "?"}, size=${formatBytes(f.file_size)}, by=${f.uploader_name ?? f.uploader ?? "?"}, at=${formatShortTime(f.upload_time)})`,
                );
              }
            }
            if (lines.length === 0) return { text: `No files or folders in group ${gid} (${folderId}).` };
            return { text: clip(lines.join("\n")) };
          }

          if (act === "get_url") {
            const fileId = optionalStr(args.file_id);
            if (!fileId) return { text: "file_id is required.", isError: true };
            const busid =
              typeof args.busid === "number" && Number.isFinite(args.busid)
                ? args.busid
                : undefined;
            const res = await bot.api.getGroupFileUrl(gid, fileId, { busid });
            return { text: JSON.stringify(res, null, 2) };
          }

          // All remaining actions mutate group files — strictly Owner only
          const denied = denyIfNotOwner(tctx, `qq_group_files.${act}`);
          if (denied) return denied;

          if (act === "upload_local") {
            if (tctx.isGroup && !tctx.allowHostToolsInGroup) {
              return {
                text: "Permission denied: uploading arbitrary local host files from a group chat is disabled for security.",
                isError: true,
              };
            }
            const rawPath = optionalStr(args.file_path);
            if (!rawPath) return { text: "file_path is required.", isError: true };
            const abs = path.resolve(expandHomePath(rawPath));
            if (!existsSync(abs)) return { text: `File not found: ${abs}`, isError: true };
            const src = await localFile(abs);
            const displayName = optionalStr(args.name) ?? path.basename(abs);
            const res = await bot.api.sendGroupFile(gid, src, {
              name: displayName,
              folderId: optionalStr(args.folder_id),
            });
            return { text: `Uploaded ${displayName} to group ${gid} (file_id=${res.file_id ?? "ok"}).` };
          }

          if (act === "create_folder") {
            const name = optionalStr(args.name);
            if (!name) return { text: "name is required for create_folder.", isError: true };
            await bot.api.createGroupFileFolder(gid, name, optionalStr(args.parent_directory) ?? "/");
            return { text: `Created folder "${name}" in group ${gid}.` };
          }

          if (act === "rename_file") {
            const fileId = optionalStr(args.file_id);
            const newName = optionalStr(args.new_name);
            if (!fileId || !newName) {
              return { text: "file_id and new_name are required.", isError: true };
            }
            await bot.api.raw("rename_group_file", {
              group_id: gid,
              file_id: fileId,
              current_parent_directory: optionalStr(args.parent_directory) ?? "/",
              new_name: newName,
            });
            return { text: `Renamed file ${fileId} to "${newName}" in group ${gid}.` };
          }

          if (act === "move_file") {
            const fileId = optionalStr(args.file_id);
            const parentDir = optionalStr(args.parent_directory) ?? "/";
            const targetDir = optionalStr(args.target_directory);
            if (!fileId || !targetDir) {
              return { text: "file_id and target_directory are required.", isError: true };
            }
            await bot.api.moveGroupFile(gid, fileId, parentDir, targetDir);
            return { text: `Moved file ${fileId} from ${parentDir} to ${targetDir}.` };
          }

          if (act === "delete_file") {
            const fileId = optionalStr(args.file_id);
            if (!fileId) return { text: "file_id is required.", isError: true };
            await bot.api.deleteGroupFile(gid, fileId);
            return { text: `Deleted group file ${fileId} from group ${gid}.` };
          }

          if (act === "rename_folder") {
            const folderId = optionalStr(args.folder_id);
            const newName = optionalStr(args.new_name);
            if (!folderId || !newName) {
              return { text: "folder_id and new_name are required.", isError: true };
            }
            await bot.api.renameGroupFileFolder(gid, folderId, newName);
            return { text: `Renamed folder ${folderId} to "${newName}".` };
          }

          if (act === "delete_folder") {
            const folderId = optionalStr(args.folder_id);
            if (!folderId) return { text: "folder_id is required.", isError: true };
            await bot.api.deleteGroupFileFolder(gid, folderId);
            return { text: `Deleted folder ${folderId} from group ${gid}.` };
          }

          return { text: `Unsupported qq_group_files action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

  // ── 5. qq_group_album: QQ Group Albums (群相册) ──
  await ctx.agentTools.registerTool<{
    action: string;
    group_id?: string;
    album_id?: string;
    album_name?: string;
    lloc?: string;
    batch_id?: string;
    content?: string;
    file?: string;
    attach_info?: string;
    self_id?: string;
  }>(
    {
      name: "qq_group_album",
      capability: "channel-social",
      description:
        "Browse and interact with QQ group albums (群相册): list_albums, list_media, comment, like, unlike, upload_image (Owner only), delete_media (Owner only).",
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false },
      promptSnippet: "Browse, like, comment on, or manage QQ group albums (群相册).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "list_albums",
              "list_media",
              "comment",
              "like",
              "unlike",
              "upload_image",
              "delete_media",
            ],
          },
          group_id: { type: "string", description: "Defaults to current QQ group." },
          album_id: { type: "string" },
          album_name: { type: "string", description: "Required for upload_image." },
          lloc: { type: "string", description: "Photo locator or video ID." },
          batch_id: { type: "string", description: "Batch ID for like / unlike." },
          content: { type: "string", description: "Comment text." },
          file: { type: "string", description: "Image path/URL for upload_image." },
          attach_info: { type: "string", description: "Pagination cursor for list_media." },
          self_id: { type: "string" },
        },
        required: ["action"],
      },
      execute: async (args, tctx) => {
        try {
          const bot = pickBot(args.self_id);
          const act = (optionalStr(args.action) ?? "").toLowerCase();
          const gid = resolveGroupId(args.group_id, tctx);
          if (gid === null) return { text: "group_id is required.", isError: true };

          if (act === "list_albums") {
            const res = await bot.api.raw("get_group_album_list", { group_id: gid });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          const albumId = optionalStr(args.album_id);
          if (!albumId) return { text: "album_id is required.", isError: true };

          if (act === "list_media") {
            const res = await bot.api.raw("get_group_album_media_list", {
              group_id: gid,
              album_id: albumId,
              ...(optionalStr(args.attach_info)
                ? { attach_info: optionalStr(args.attach_info) }
                : {}),
            });
            return { text: clip(JSON.stringify(res, null, 2)) };
          }

          if (act === "comment") {
            const denied = denyIfNotOwner(tctx, "qq_group_album.comment");
            if (denied) return denied;
            const lloc = optionalStr(args.lloc);
            const content = optionalStr(args.content);
            if (!lloc || !content) {
              return { text: "lloc and content are required for comment.", isError: true };
            }
            const res = await bot.api.raw("do_group_album_comment", {
              group_id: gid,
              album_id: albumId,
              lloc,
              content,
            });
            return { text: JSON.stringify(res ?? { ok: true }, null, 2) };
          }

          if (act === "like" || act === "unlike") {
            const denied = denyIfNotOwner(tctx, `qq_group_album.${act}`);
            if (denied) return denied;
            const batchId = optionalStr(args.batch_id);
            if (!batchId) return { text: "batch_id is required.", isError: true };
            const rpc =
              act === "like"
                ? "set_group_album_media_like"
                : "cancel_group_album_media_like";
            const res = await bot.api.raw(rpc, {
              group_id: gid,
              album_id: albumId,
              batch_id: batchId,
              ...(optionalStr(args.lloc) ? { lloc: optionalStr(args.lloc) } : {}),
            });
            return { text: JSON.stringify(res ?? { ok: true }, null, 2) };
          }

          if (act === "upload_image" || act === "delete_media") {
            const denied = denyIfNotOwner(tctx, `qq_group_album.${act}`);
            if (denied) return denied;
            if (act === "upload_image") {
              const albumName = optionalStr(args.album_name);
              const file = optionalStr(args.file);
              if (!albumName || !file) {
                return { text: "album_name and file are required.", isError: true };
              }
              if (
                tctx.isGroup &&
                !tctx.allowHostToolsInGroup &&
                !/^https?:\/\//i.test(file)
              ) {
                return {
                  text: "Permission denied: local filesystem paths in upload_image are disabled in group chats.",
                  isError: true,
                };
              }
              await bot.api.raw("upload_image_to_qun_album", {
                group_id: gid,
                album_id: albumId,
                album_name: albumName,
                file,
              });
              return { text: `Uploaded image to album "${albumName}" (${albumId}).` };
            }
            const lloc = optionalStr(args.lloc);
            if (!lloc) return { text: "lloc is required for delete_media.", isError: true };
            const res = await bot.api.raw("del_group_album_media", {
              group_id: gid,
              album_id: albumId,
              lloc,
            });
            return { text: JSON.stringify(res ?? { ok: true }, null, 2) };
          }

          return { text: `Unsupported qq_group_album action "${act}".`, isError: true };
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
      },
    },
    ctx,
  );

}
