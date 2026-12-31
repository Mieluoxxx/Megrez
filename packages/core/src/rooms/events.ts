import type { FederatedRoomMessage } from "../federation.js";

export function roomMessageEvent(m: FederatedRoomMessage) {
  const base = { seq: m.seq, segment_id: `room:${m.roomId}` };
  if (m.role === "system") {
    return {
      ...base,
      kind: "turn-notice",
      payload: { type: "turn-notice", detail: { severity: "warning", text: m.text } },
    };
  }
  const sender = { sender: m.sender, sender_name: m.senderName, sender_host: m.senderHost };
  if (m.role === "user") {
    return { ...base, kind: "user", payload: { type: "user", text: m.text, images: [], ...sender } };
  }
  return {
    ...base,
    kind: "assistant",
    payload: {
      type: "assistant",
      ...sender,
      blocks: [{ type: "text", text: `**${m.senderName}** \`${m.sender}\`\n\n${m.text}` }],
    },
  };
}
