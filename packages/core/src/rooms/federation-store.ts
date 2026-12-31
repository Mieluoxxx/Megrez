import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FederatedRoomMessage, FederatedRoomRecord } from "../federation.js";

type RoomRow = {
  id: string;
  name: string;
  anchor_host: string;
  members_json: string;
  created_at: number;
  updated_at: number;
};

function roomFromRow(r: RoomRow): FederatedRoomRecord {
  return {
    id: r.id,
    name: r.name,
    anchorHost: r.anchor_host,
    members: JSON.parse(r.members_json) as string[],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listRooms(db: DatabaseSync): FederatedRoomRecord[] {
  const rows = db
    .prepare(
      `SELECT id, name, anchor_host, members_json, created_at, updated_at
         FROM fed_rooms ORDER BY updated_at DESC`,
    )
    .all() as RoomRow[];
  return rows.map(roomFromRow);
}

export function getRoom(db: DatabaseSync, roomId: string): FederatedRoomRecord | null {
  const r = db
    .prepare(
      `SELECT id, name, anchor_host, members_json, created_at, updated_at
         FROM fed_rooms WHERE id = ?`,
    )
    .get(roomId) as RoomRow | undefined;
  return r ? roomFromRow(r) : null;
}

export function insertRoom(db: DatabaseSync, hostId: string, name: string, members: string[]): FederatedRoomRecord {
  const now = Date.now();
  const id = `room-${randomUUID().slice(0, 8)}`;
  db
    .prepare(
      `INSERT INTO fed_rooms (id, name, anchor_host, members_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, name, hostId, JSON.stringify(members), now, now);
  return { id, name, anchorHost: hostId, members, createdAt: now, updatedAt: now };
}

export function updateMembers(db: DatabaseSync, existing: FederatedRoomRecord, roomId: string, next: string[]) {
  const now = Date.now();
  db
    .prepare(`UPDATE fed_rooms SET members_json = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(next), now, roomId);
  return { ...existing, members: next, updatedAt: now };
}

export function deleteRoom(db: DatabaseSync, roomId: string): boolean {
  const info = db.prepare(`DELETE FROM fed_rooms WHERE id = ?`).run(roomId);
  db.prepare(`DELETE FROM fed_room_messages WHERE room_id = ?`).run(roomId);
  return Number(info.changes ?? 0) > 0;
}

export function listMessages(db: DatabaseSync, roomId: string, limit: number): FederatedRoomMessage[] {
  const rows = db
    .prepare(
      `SELECT id, room_id, seq, sender, sender_name, sender_host, role, text, created_at
         FROM fed_room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?`,
    )
    .all(roomId, Math.max(1, Math.min(500, limit))) as Array<{
    id: string;
    room_id: string;
    seq: number;
    sender: string;
    sender_name: string;
    sender_host: string;
    role: "user" | "assistant" | "system";
    text: string;
    created_at: number;
  }>;
  return rows.reverse().map((r) => ({
    id: r.id,
    roomId: r.room_id,
    seq: r.seq,
    sender: r.sender,
    senderName: r.sender_name,
    senderHost: r.sender_host,
    role: r.role,
    text: r.text,
    createdAt: r.created_at,
  }));
}

export function appendMessage(
  db: DatabaseSync,
  roomId: string,
  msg: Omit<FederatedRoomMessage, "id" | "roomId" | "seq" | "createdAt">,
): FederatedRoomMessage {
  const row = db
    .prepare(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM fed_room_messages WHERE room_id = ?`)
    .get(roomId) as { max_seq?: number } | undefined;
  const seq = Number(row?.max_seq ?? 0) + 1;
  const now = Date.now();
  const id = `rmsg-${randomUUID().slice(0, 8)}`;
  db
    .prepare(
      `INSERT INTO fed_room_messages (id, room_id, seq, sender, sender_name, sender_host, role, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, roomId, seq, msg.sender, msg.senderName, msg.senderHost, msg.role, msg.text, now);
  db.prepare(`UPDATE fed_rooms SET updated_at = ? WHERE id = ?`).run(now, roomId);
  const full: FederatedRoomMessage = {
    id,
    roomId,
    seq,
    sender: msg.sender,
    senderName: msg.senderName,
    senderHost: msg.senderHost,
    role: msg.role,
    text: msg.text,
    createdAt: now,
  };
  return full;
}
