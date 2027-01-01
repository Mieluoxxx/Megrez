import type { MegrezControlPlane } from "../control-plane.js";
import type { FederatedRoomMessage } from "../federation.js";
import type { RoomDispatch, RoomReply } from "./delivery.js";

interface ControlDispatch extends RoomDispatch {
  broadcast: (roomId: string, method: string, payload: Record<string, unknown>) => void;
  callHost: (opts: {
    host: string;
    port: number;
    token: string;
    method: string;
    params: Record<string, unknown>;
    timeoutMs: number;
  }) => Promise<RoomReply>;
}

export function dispatchControlRoom(
  plane: Pick<MegrezControlPlane, "getHost" | "getRoom" | "enqueueMailbox" | "appendRoomMessage">,
  dispatch: ControlDispatch,
) {
  const { room, roomId, text, userMessage, memory, question, targets, parseAddress, stopped, callHost, broadcast } = dispatch;
  const queued: string[] = [];
  const replies: FederatedRoomMessage[] = [];

  const tasks = targets.map(async (memberAddr) => {
    const { botId, hostId } = parseAddress(memberAddr);
    const packet = memory.context(question, memberAddr);
    const host = plane.getHost(hostId);
    const turnPayload = {
      bot_id: botId,
      room_id: roomId,
      room_name: room.name,
      anchor_host: room.anchorHost,
      from: `${userMessage.senderName} (${userMessage.sender})`,
      text,
      message_seq: userMessage.seq,
      message_id: userMessage.id,
      memory_event: packet.event,
      memory_hints: question.hints,
      memory_evidence: packet.evidence,
      recent_context: packet.context,
    };
    if (!host || !host.online || !host.preferredIp || !host.apiToken) {
      plane.enqueueMailbox({
        targetHost: hostId,
        targetBot: botId,
        kind: "room_turn",
        payload: turnPayload,
      });
      queued.push(memberAddr);
      const queuedMsg = plane.appendRoomMessage(roomId, {
        sender: memberAddr,
        senderName: botId,
        senderHost: hostId,
        role: "system",
        text: `[宿主 ${hostId} 当前离线，已写入云端邮箱，恢复上线后自动投递]`,
      });
      replies.push(queuedMsg);
      return;
    }

    broadcast(roomId, "turn.state", {
      session_id: `room:${roomId}`,
      state: "streaming",
      turn: 1,
      step: 1,
      member: memberAddr,
    });

    let received = false;
    try {
      const res = await callHost({
        host: host.preferredIp,
        port: host.port,
        token: host.apiToken,
        method: "peer.room_turn",
        params: turnPayload,
        timeoutMs: 120_000,
      });
      received = true;
      if (stopped()) return;
      if (!plane.getRoom(roomId)?.members.includes(memberAddr)) return;
      const body = String(res?.text || "").trim();
      if (!res?.error && body && !body.includes("[PASS]")) {
        replies.push(
          plane.appendRoomMessage(roomId, {
            sender: memberAddr,
            senderName: res?.bot_name || botId,
            senderHost: hostId,
            role: "assistant",
            text: body,
          }),
        );
        memory.complete(roomId, packet, memberAddr, body, String(replies.at(-1)!.seq));
      } else if (res?.error) {
        replies.push(
          plane.appendRoomMessage(roomId, {
            sender: memberAddr,
            senderName: res?.bot_name || botId,
            senderHost: hostId,
            role: "system",
            text: `[Error ${memberAddr}]: ${res.error}`,
          }),
        );
      } else if (res?.ok) {
        memory.complete(roomId, packet, memberAddr, "");
      }
    } catch (err) {
      if (received) throw err;
      if (stopped() || !plane.getRoom(roomId)?.members.includes(memberAddr)) return;
      plane.enqueueMailbox({
        targetHost: hostId,
        targetBot: botId,
        kind: "room_turn",
        payload: turnPayload,
      });
      queued.push(memberAddr);
      const msg = err instanceof Error ? err.message : String(err);
      replies.push(
        plane.appendRoomMessage(roomId, {
          sender: memberAddr,
          senderName: botId,
          senderHost: hostId,
          role: "system",
          text: `[投递 ${memberAddr} 失败，已转存离线邮箱]: ${msg}`,
        }),
      );
    } finally {
      if (!stopped()) {
        broadcast(roomId, "turn.state", {
          session_id: `room:${roomId}`,
          state: "idle",
          turn: 1,
          step: 0,
          member: memberAddr,
        });
      }
    }
  });
  return { tasks, queued, replies };
}
