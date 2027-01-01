import type { Context } from "cordis";
import { roomMessageEvent } from "../rooms/events.js";

export async function buildRoomSnapshot(ctx: Context, roomId: string, limit = 80) {
  const fed = ctx.federation;
  if (!fed) throw new Error("FederationService not enabled");
  const room = await fed.getRoom(roomId);
  if (!room) throw new Error(`Room "${roomId}" not found`);
  const msgs = await fed.listRoomMessages(roomId, limit);
  return {
    session: {
      id: `room:${room.id}`,
      title: room.name,
      cwd: ctx.lifeline.workspaceRoot,
      machine: fed.hostId,
      created_at: room.createdAt,
      updated_at: room.updatedAt,
      handoff_segments: 0,
    },
    room,
    protocol: "megrez-room",
    engine: "federation",
    protocol_version: "2.0",
    bridge_version: "megrez",
    state: "idle",
    config: { provider: null, model: `${room.members.length} bots`, reasoning_effort: null, approval_mode: "auto" },
    context: { used_tokens: 0, max_tokens: null },
    events: msgs.map(roomMessageEvent),
    has_more: false,
    next_cursor: null,
    active_turn: null,
    pending_interactions: [],
    queued_inputs: [],
    subagents: [],
    native_schedules: [],
  };
}

export async function dispatchRoomRpc(
  ctx: Context,
  method: string,
  params: Record<string, unknown>,
  currentRoom: string | null,
) {
  const fed = ctx.federation;
  if (method === "room.list") return { ok: true, rooms: fed ? await fed.listLocalRooms() : [] };
  if (!fed) throw new Error("FederationService not enabled");
  const roomId = String(params.room_id ?? currentRoom ?? "");
  switch (method) {
    case "room.create":
      return { ok: true, room: await fed.createRoom(params) };
    case "room.memory": {
      const bound = currentRoom || roomId;
      if (!(await fed.getRoom(bound))) throw new Error("Unknown room");
      throw new Error("Room memory is authoritative on Control Plane and is not writable via host RPC");
    }
    case "room.update":
      return { ok: true, room: await fed.updateRoom(currentRoom || roomId, params) };
    case "room.delete":
      return { ok: true, deleted: await fed.deleteRoom(String(params.room_id ?? "")) };
    case "room.history":
      return { ok: true, messages: await fed.listRoomMessages(roomId, Number(params.limit ?? 80)) };
    case "room.post":
      return await fed.postToRoom(roomId, {
        text: String(params.text ?? ""),
        sender: typeof params.sender === "string" ? params.sender : "owner",
        senderName: typeof params.sender_name === "string" ? params.sender_name : "Owner",
        targets: Array.isArray(params.targets) ? params.targets.map(String) : undefined,
        wait: Boolean(params.wait),
      });
    default:
      throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  }
}

export async function dispatchRoomSession(
  ctx: Context,
  roomId: string,
  method: string,
  params: Record<string, unknown>,
) {
  if (method === "session.subscribe") {
    return await buildRoomSnapshot(ctx, roomId, Number(params.limit ?? 80));
  }
  if (method === "turn.submit") {
    if (!ctx.federation) throw new Error("FederationService not enabled");
    if (Array.isArray(params.attachments) && params.attachments.length) throw new Error("Room messages support text only");
    const text = String(params.text ?? "").trim();
    await ctx.federation.postToRoom(roomId, { text });
    return { ok: true };
  }
  if (method === "capabilities.list") {
    return { providers: [], models: [], skills: [], plugins: { plugins: [] }, mcp_statuses: [], supports: { attachments: false } };
  }
  if (method === "memory.overview") {
    return { own: { resident: [], topics: [] }, global: { resident: [], topics: [] }, proposals: [] };
  }
  if (method === "bot.profile") {
    const room = await ctx.federation?.getRoom(roomId);
    return {
      id: roomId,
      name: room?.name ?? roomId,
      is_room: true,
      members: room?.members ?? [],
      host_machine: ctx.federation?.hostId ?? "local",
    };
  }
  return { ok: true };
}
