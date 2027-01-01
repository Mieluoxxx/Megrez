import type { FederatedRoomRecord } from "../federation.js";

export function resolveRoomTargets(
  room: FederatedRoomRecord,
  text: string,
  explicit?: string[],
): string[] {
  const targets = new Set<string>();
  const add = (token: string) => {
    const key = token.toLowerCase();
    const matches = room.members.filter((member) => {
      const address = member.toLowerCase();
      return address === key || address.split("@")[0] === key;
    });
    if (!matches.length) throw new Error("Unknown room member: @" + token);
    if (matches.length > 1) throw new Error("Use a full address: " + matches.map((m) => "@" + m).join(" or "));
    targets.add(matches[0]!);
  };
  if (explicit?.length) {
    for (const member of explicit) add(member.trim());
  } else {
    for (const match of text.matchAll(/(?<![a-z0-9._%+@-])@([a-z0-9._@-]*)/gi)) {
      const token = match[1]!.replace(/\.+$/, "");
      if (!token) throw new Error("Choose a room member after @");
      add(token);
    }
  }
  if (targets.size) return [...targets];
  if (room.steward && room.members.includes(room.steward)) return [room.steward];
  throw new Error("Mention a member with @ or choose a room steward");
}
