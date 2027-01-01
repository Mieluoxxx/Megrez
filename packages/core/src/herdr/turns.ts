import type { ImageAttachment } from "@mizar/sdk";
import type { Context } from "cordis";
import type { MegrezBotConfig } from "../config.js";
import { Logger } from "../runtime.js";

const logger = new Logger("megrez:herdr-bridge");

export async function submitTurn(
  ctx: Context,
  bot: MegrezBotConfig,
  targetKey: string,
  params: Record<string, unknown>,
  nextTurnNum: number,
) {
  const text = String(params.text ?? "").trim();
  const mode = String(params.mode ?? "followup");
  if (mode !== "followup" && mode !== "steer") {
    throw new Error(`Unsupported turn mode: ${mode}`);
  }
  const rawAttachments = Array.isArray(params.attachments ?? params.images)
    ? ((params.attachments ?? params.images) as Array<Record<string, unknown>>)
    : [];
  if (rawAttachments.length > 6) throw new Error("At most six images are allowed");
  const images: ImageAttachment[] = rawAttachments.map((a) => {
    if (typeof a?.data !== "string" || !a.data.trim()) throw new Error("Empty image attachment");
    return { mediaType: String(a.mediaType ?? a.mimeType ?? a.mime_type ?? "image/png"), data: a.data };
  });
  const rawPreNotices = Array.isArray(params.pre_turn_notices)
    ? (params.pre_turn_notices as Array<Record<string, unknown>>)
    : [];
  const clientPreNotices = rawPreNotices
    .map((n) => ({
      source: String(n?.source ?? "client").trim() || "client",
      text: String(n?.text ?? "").trim().slice(0, 4000),
    }))
    .filter((n) => n.text.length > 0)
    .slice(0, 8);

  if (!text && images.length === 0) throw new Error("Empty message");

  if (mode === "steer") {
    const res = await ctx.lifeline.steer(targetKey, text, { platform: "herdr" }, images);
    return {
      ok: res.accepted === true,
      steered: res.accepted === true,
      accepted: res.accepted === true,
      reason: res.reason,
      message_id: res.messageId,
    };
  }
  const wasBusy = ctx.lifeline.isBusy(targetKey) || ctx.lifeline.getQueueLength(targetKey) > 0;
  const isolated = targetKey.startsWith("task:");
  void ctx.lifeline
    .sendTurn({
      lifelineKey: targetKey,
      bot,
      isMainBot: !isolated && ctx.team?.isMainBot(bot.id),
      isGroup: false,
      platform: "herdr",
      channelId: isolated ? targetKey : `herdr:${bot.id}`,
      userId: "owner",
      userName: "Owner",
      isOwner: true,
      input: isolated
        ? text
        : `[via herdr · role:owner] ${text || "请查看附带的图片。"}`,
      ...(images.length > 0 ? { images } : {}),
      extraPromptSection: ctx.team?.getExtraPromptForBot(bot.id),
      disabledTools: ctx.team?.getDisabledToolsForBot(bot.id),
      preTurnNotices: [
        ...(isolated
          ? []
          : (ctx.team?.consumePendingNotesForBot(bot.id) ?? [])),
        ...clientPreNotices,
      ],
    })
    .catch((err) => {
      logger.warn(
        `Herdr turn.submit failed for ${targetKey}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

  return { ok: true, turn: nextTurnNum, queued: wasBusy };
}
