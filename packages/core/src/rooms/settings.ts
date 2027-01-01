import type { DatabaseSync } from "node:sqlite";
import type { FederatedRoomRecord } from "../federation.js";

type RoomSettings = Pick<FederatedRoomRecord, "name" | "members" | "steward">;

export function ensureStewardColumn(db: DatabaseSync, table: "cp_rooms" | "fed_rooms") {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === "steward")) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN steward TEXT`);
  }
}

export function roomSettings(
  input: Record<string, unknown>,
  previous?: RoomSettings,
  localHost?: string,
): RoomSettings {
  const name = input.name === undefined ? previous?.name : input.name;
  if (typeof name !== "string" || !name.trim()) throw new Error("Room name is required");
  const address = (value: unknown) => {
    if (typeof value !== "string") throw new Error("Invalid room member");
    const raw = value.trim().toLowerCase();
    const member = localHost && !raw.includes("@") ? raw + "@" + localHost : raw;
    if (!/^[a-z0-9._-]+@[a-z0-9._-]+$/.test(member)) throw new Error("Expected bot@host: " + raw);
    return member;
  };
  const raw = input.members === undefined ? previous?.members : input.members;
  if (!Array.isArray(raw) || !raw.length) throw new Error("A room needs at least one member");
  const members = [...new Set(raw.map(address))];
  const choice = input.steward === undefined ? previous?.steward : input.steward;
  const steward = choice == null ? null : address(choice);
  if (steward && !members.includes(steward)) throw new Error("Steward must be a room member");
  return { name: name.trim(), members, steward };
}

export function updateRoom(
  db: DatabaseSync,
  table: "cp_rooms" | "fed_rooms",
  room: FederatedRoomRecord,
  settings: RoomSettings,
): FederatedRoomRecord {
  const updatedAt = Date.now();
  db.prepare(`UPDATE ${table} SET name = ?, members_json = ?, steward = ?, updated_at = ? WHERE id = ?`)
    .run(settings.name, JSON.stringify(settings.members), settings.steward, updatedAt, room.id);
  return { ...room, ...settings, updatedAt };
}
