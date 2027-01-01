import type { FederatedRoomMessage, FederationService } from "../federation.js";
import type { RoomDispatch, RoomReply } from "./delivery.js";

interface FederationDispatch extends RoomDispatch {
  emit: (event: string, payload: Record<string, unknown>) => void;
  append: (
    roomId: string,
    message: Omit<FederatedRoomMessage, "id" | "roomId" | "seq" | "createdAt">,
  ) => FederatedRoomMessage;
  warn: (message: string) => void;
}

export function dispatchFederatedRoom(
  federation: Pick<FederationService, "callPeerRpc" | "getRoom">,
  dispatch: FederationDispatch,
) {
  const { room, roomId, text, userMessage, memory, question, targets, parseAddress, stopped, emit, append, warn } = dispatch;
  const replies: FederatedRoomMessage[] = [];
  const tasks = targets.map((memberAddr) => {
    const { botId, hostId } = parseAddress(memberAddr);
    const packet = memory.context(question, memberAddr);
    emit("room.member_state", {
      room_id: roomId,
      member: memberAddr,
      state: "thinking",
    });
    return federation.callPeerRpc<RoomReply>(hostId, "peer.room_turn", {
      bot_id: botId,
      room_id: roomId,
      room_name: room.name,
      anchor_host: room.anchorHost,
      from: `${userMessage.senderName} (${userMessage.sender})`,
      text,
      message_seq: userMessage.seq,
      message_id: userMessage.id,
      memory_event: packet.event,
      memory_evidence: packet.evidence,
      recent_context: packet.context,
    })
      .then((reply) => {
        if (stopped()) return;
        if (!federation.getRoom(roomId)?.members.includes(memberAddr)) return;
        const body = String(reply?.text ?? "").trim();
        if (!reply?.error && body && !body.includes("[PASS]")) {
          const msg = append(roomId, {
            sender: memberAddr,
            senderName: reply?.bot_name || botId,
            senderHost: hostId,
            role: "assistant",
            text: body,
          });
          replies.push(msg);
          memory.complete(roomId, packet, memberAddr, body, String(msg.seq));
        } else if (reply?.error) {
          const msg = append(roomId, {
            sender: memberAddr,
            senderName: reply?.bot_name || botId,
            senderHost: hostId,
            role: "system",
            text: `[Error from ${memberAddr}]: ${reply.error}`,
          });
          replies.push(msg);
        } else if (reply?.ok) {
          memory.complete(roomId, packet, memberAddr, "");
        }
      })
      .catch((err) => {
        if (stopped()) return;
        const msg = err instanceof Error ? err.message : String(err);
        warn(`room ${roomId} delivery to ${memberAddr} failed: ${msg}`);
        const rec = append(roomId, {
          sender: memberAddr,
          senderName: botId,
          senderHost: hostId,
          role: "system",
          text: `[Unreachable ${memberAddr}]: ${msg}`,
        });
        replies.push(rec);
      })
      .finally(() => {
        if (!stopped()) {
          emit("room.member_state", {
            room_id: roomId,
            member: memberAddr,
            state: "idle",
          });
        }
      });
  });
  return { tasks, replies };
}
