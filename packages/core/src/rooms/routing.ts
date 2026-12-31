import type { FederatedRoomMessage, FederatedRoomRecord } from "../federation.js";

export function mentionedMembers(
  room: FederatedRoomRecord,
  text: string,
  botIdOf: (member: string) => string,
): string[] {
  const mentions = new Set<string>();
  for (const m of text.matchAll(/@([a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+)?)/g)) {
    const tok = m[1]!.toLowerCase();
    for (const member of room.members) {
      const botId = botIdOf(member);
      if (member.toLowerCase() === tok || botId.toLowerCase() === tok) {
        mentions.add(member);
      }
    }
  }
  return mentions.size > 0 ? [...mentions] : room.members.slice(0, 4);
}

export function recentRoomContext(messages: FederatedRoomMessage[]): string {
  return messages
    .map((m) => `[${m.senderName} (${m.sender})]: ${m.text.slice(0, 600)}`)
    .join("\n");
}
