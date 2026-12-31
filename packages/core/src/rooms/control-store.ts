import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FederatedRoomMessage, FederatedRoomRecord } from "../federation.js";

function roomFromRow(r: Record<string, unknown>): FederatedRoomRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    anchorHost: "control-plane",
    members: JSON.parse(String(r.members_json || "[]")) as string[],
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export function listRooms(db: DatabaseSync): FederatedRoomRecord[] {
  const rows = db
    .prepare(`SELECT id, name, members_json, created_at, updated_at FROM cp_rooms ORDER BY updated_at DESC`)
    .all() as Array<Record<string, unknown>>;
  return rows.map(roomFromRow);
}

export function getRoom(db: DatabaseSync, roomId: string): FederatedRoomRecord | null {
  const r = db
    .prepare(`SELECT id, name, members_json, created_at, updated_at FROM cp_rooms WHERE id = ?`)
    .get(roomId) as Record<string, unknown> | undefined;
  return r ? roomFromRow(r) : null;
}

export function createRoom(db: DatabaseSync, opts: { name: string; members: string[] }): FederatedRoomRecord {
  const name = String(opts.name || "").trim();
  if (!name) throw new Error("Room name is required");
  const members = Array.from(
    new Set((opts.members || []).map((m) => String(m || "").trim()).filter((m) => m.includes("@"))),
  );
  const id = `room-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  db
    .prepare(`INSERT INTO cp_rooms (id, name, members_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
    .run(id, name, JSON.stringify(members), now, now);
  return { id, name, anchorHost: "control-plane", members, createdAt: now, updatedAt: now };
}

export function deleteRoom(db: DatabaseSync, roomId: string): boolean {
  const info = db.prepare(`DELETE FROM cp_rooms WHERE id = ?`).run(roomId);
  db.prepare(`DELETE FROM cp_room_messages WHERE room_id = ?`).run(roomId);
  return Number(info.changes ?? 0) > 0;
}

export function listMessages(db: DatabaseSync, roomId: string, limit: number): FederatedRoomMessage[] {
  const rows = db
    .prepare(
      `SELECT id, room_id, seq, sender, sender_name, sender_host, role, text, created_at
         FROM cp_room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(roomId, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
  return rows.reverse().map((r) => ({
    id: String(r.id),
    roomId: String(r.room_id),
    seq: Number(r.seq),
    sender: String(r.sender),
    senderName: String(r.sender_name),
    senderHost: String(r.sender_host),
    role: String(r.role) as "user" | "assistant" | "system",
    text: String(r.text),
    createdAt: Number(r.created_at),
  }));
}

export function appendMessage(
  db: DatabaseSync,
  roomId: string,
  msg: Omit<FederatedRoomMessage, "id" | "roomId" | "seq" | "createdAt">,
): FederatedRoomMessage {
  const row = db
    .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM cp_room_messages WHERE room_id = ?`)
    .get(roomId) as { max_seq?: number } | undefined;
  const seq = Number(row?.max_seq ?? 0) + 1;
  const now = Date.now();
  const id = `rmsg-${randomUUID().slice(0, 8)}`;
  db
    .prepare(
      `INSERT INTO cp_room_messages (id, room_id, seq, sender, sender_name, sender_host, role, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, roomId, seq, msg.sender, msg.senderName, msg.senderHost, msg.role, msg.text, now);
  db.prepare(`UPDATE cp_rooms SET updated_at = ? WHERE id = ?`).run(now, roomId);
  const full: FederatedRoomMessage = { id, roomId, seq, ...msg, createdAt: now };
  return full;
}
