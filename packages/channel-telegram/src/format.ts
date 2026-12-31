export function splitTelegramMessage(text: string, maxLen = 4000): string[] {
  if (!text) return [];
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    let splitIdx = -1;
    const window = remaining.slice(0, maxLen);

    const paraIdx = window.lastIndexOf("\n\n");
    if (paraIdx > maxLen * 0.3) {
      splitIdx = paraIdx + 2;
    } else {
      const lineIdx = window.lastIndexOf("\n");
      if (lineIdx > maxLen * 0.3) {
        splitIdx = lineIdx + 1;
      } else {
        const spaceIdx = window.lastIndexOf(" ");
        if (spaceIdx > maxLen * 0.3) {
          splitIdx = spaceIdx + 1;
        }
      }
    }

    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }

    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx);
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Normalizes `/cmd@bot_username args` -> `/cmd args` when addressed to this bot
 * (or without `@target`). Returns `null` if addressed to a different bot.
 */
export function extractBotCommand(
  text: string,
  botUsername?: string,
): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;

  const match = /^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(
    trimmed,
  );
  if (!match) return null;

  const cmd = match[1];
  const targetBot = match[2];
  const rest = match[3]?.trim() ?? "";

  if (targetBot && botUsername) {
    if (targetBot.toLowerCase() !== botUsername.toLowerCase()) {
      return null;
    }
  } else if (targetBot && !botUsername) {
    return null;
  }

  return rest ? `/${cmd} ${rest}` : `/${cmd}`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function shouldRespondInGroup(params: {
  text: string;
  botUsername?: string;
  botId?: number;
  replyToUserId?: number;
  groupPolicy: "mention" | "always";
}): { respond: boolean; cleanedText: string } {
  const { text, botUsername, botId, replyToUserId, groupPolicy } = params;
  const trimmed = text.trim();

  if (trimmed.startsWith("/")) {
    const normalized = extractBotCommand(trimmed, botUsername);
    if (normalized) {
      return { respond: true, cleanedText: normalized };
    }
    return { respond: false, cleanedText: trimmed };
  }

  const mentionRegex = botUsername
    ? new RegExp(`@${escapeRegExp(botUsername)}\\b`, "ig")
    : null;
  const hasMention = mentionRegex ? mentionRegex.test(trimmed) : false;
  const cleanedText = mentionRegex
    ? trimmed.replace(mentionRegex, "").replace(/\s{2,}/g, " ").trim()
    : trimmed;

  if (groupPolicy === "always") {
    return { respond: true, cleanedText };
  }

  const isReplyToBot =
    botId !== undefined &&
    replyToUserId !== undefined &&
    replyToUserId === botId;

  if (hasMention || isReplyToBot) {
    return { respond: true, cleanedText };
  }

  return { respond: false, cleanedText: trimmed };
}
