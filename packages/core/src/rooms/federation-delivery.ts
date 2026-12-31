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
  federation: Pick<FederationService, "callPeerRpc">,
  dispatch: FederationDispatch,
) {
  const { room, roomId, text, userMessage, recentContext, targets, parseAddress, stopped, emit, append, warn } = dispatch;
  const replies: FederatedRoomMessage[] = [];
  const tasks = targets.map((memberAddr) => {
    const { botId, hostId } = parseAddress(memberAddr);
    emit("room.member_state", {
      room_id: roomId,
      member: memberAddr,
      state: "thinking",
    });
    return federation.callPeerRpc<RoomReply>(hostId, "peer.room_turn", {
      bot_id: botId,
      room_id: roomId,
      room_name: room.name,
      from: `${userMessage.senderName} (${userMessage.sender})`,
      text,
      recent_context: recentContext,
    })
      .then((reply) => {
        if (stopped()) return;
        const body = String(reply?.text ?? "").trim();
        if (body && !body.includes("[PASS]")) {
          const msg = append(roomId, {
            sender: memberAddr,
            senderName: reply?.bot_name || botId,
            senderHost: hostId,
            role: "assistant",
            text: body,
          });
          replies.push(msg);
        } else if (reply?.error) {
          const msg = append(roomId, {
            sender: memberAddr,
            senderName: reply?.bot_name || botId,
            senderHost: hostId,
            role: "system",
            text: `[Error from ${memberAddr}]: ${reply.error}`,
          });
          replies.push(msg);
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
