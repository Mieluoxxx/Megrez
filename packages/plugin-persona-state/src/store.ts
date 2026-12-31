import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveMegrezHome } from "@megrez/core";

export interface StoredBotEnergy {
  botId: string;
  energy: number;
  debt: number;
  updatedAt: number;
}

export interface StoredUserHarassment {
  botId: string;
  roomId: string;
  userId: string;
  annoyance: number;
  mutedUntil: number;
  warned: boolean;
  updatedAt: number;
}

export interface StoredWeatherState {
  key: string;
  location: string;
  latitude: number;
  longitude: number;
  condition: string;
  prevCondition: string;
  tempC: number;
  apparentC: number;
  humidity: number;
  windKmh: number;
  transition: string;
  transitionUntil: number;
  updatedAt: number;
}

/**
 * Lightweight SQLite persistence for RP persona states (`~/.megrez/persona-state.sqlite`),
 * keeping fatigue/energy and active silence cooldowns intact across gateway restarts.
 */
export class PersonaStateStore {
  private readonly db: DatabaseSync;
  private readonly energyCache = new Map<string, StoredBotEnergy | null>();
  private readonly harassmentCache = new Map<string, StoredUserHarassment | null>();
  private readonly weatherCache = new Map<string, StoredWeatherState | null>();

  constructor(dbFile?: string) {
    const resolved =
      dbFile?.trim() || path.join(resolveMegrezHome(), "persona-state.sqlite");
    mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -8000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_energy (
        bot_id TEXT PRIMARY KEY,
        energy REAL NOT NULL,
        debt REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_harassment (
        bot_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        annoyance REAL NOT NULL,
        muted_until INTEGER NOT NULL DEFAULT 0,
        warned INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, room_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS bot_weather (
        key TEXT PRIMARY KEY,
        location TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        condition TEXT NOT NULL,
        prev_condition TEXT NOT NULL,
        temp_c REAL NOT NULL,
        apparent_c REAL NOT NULL,
        humidity REAL NOT NULL,
        wind_kmh REAL NOT NULL,
        transition TEXT NOT NULL DEFAULT 'steady',
        transition_until INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("bot_energy", "debt", "REAL NOT NULL DEFAULT 0");
    this.ensureColumn("user_harassment", "warned", "INTEGER NOT NULL DEFAULT 0");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  getBotEnergy(botId: string): StoredBotEnergy | null {
    const cached = this.energyCache.get(botId);
    if (cached !== undefined) return cached;
    const row = this.db
      .prepare("SELECT bot_id, energy, debt, updated_at FROM bot_energy WHERE bot_id = ?")
      .get(botId) as { bot_id: string; energy: number; debt: number; updated_at: number } | undefined;
    const res = row
      ? {
          botId: row.bot_id,
          energy: row.energy,
          debt: row.debt ?? 0,
          updatedAt: row.updated_at,
        }
      : null;
    this.energyCache.set(botId, res);
    return res;
  }

  saveBotEnergy(state: StoredBotEnergy): void {
    this.db
      .prepare(
        `INSERT INTO bot_energy (bot_id, energy, debt, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET
           energy = excluded.energy,
           debt = excluded.debt,
           updated_at = excluded.updated_at`,
      )
      .run(state.botId, state.energy, state.debt, state.updatedAt);
    this.energyCache.set(state.botId, { ...state });
  }

  getUserHarassment(
    botId: string,
    roomId: string,
    userId: string,
  ): StoredUserHarassment | null {
    const k = `${botId}\0${roomId}\0${userId}`;
    const cached = this.harassmentCache.get(k);
    if (cached !== undefined) return cached;
    const row = this.db
      .prepare(
        `SELECT bot_id, room_id, user_id, annoyance, muted_until, warned, updated_at
         FROM user_harassment
         WHERE bot_id = ? AND room_id = ? AND user_id = ?`,
      )
      .get(botId, roomId, userId) as
      | {
          bot_id: string;
          room_id: string;
          user_id: string;
          annoyance: number;
          muted_until: number;
          warned: number;
          updated_at: number;
        }
      | undefined;
    const res = row
      ? {
          botId: row.bot_id,
          roomId: row.room_id,
          userId: row.user_id,
          annoyance: row.annoyance,
          mutedUntil: row.muted_until,
          warned: Boolean(row.warned),
          updatedAt: row.updated_at,
        }
      : null;
    this.harassmentCache.set(k, res);
    return res;
  }

  saveUserHarassment(state: StoredUserHarassment): void {
    this.db
      .prepare(
        `INSERT INTO user_harassment (bot_id, room_id, user_id, annoyance, muted_until, warned, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, room_id, user_id) DO UPDATE SET
           annoyance = excluded.annoyance,
           muted_until = excluded.muted_until,
           warned = excluded.warned,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.botId,
        state.roomId,
        state.userId,
        state.annoyance,
        state.mutedUntil,
        state.warned ? 1 : 0,
        state.updatedAt,
      );
    this.harassmentCache.set(
      `${state.botId}\0${state.roomId}\0${state.userId}`,
      { ...state },
    );
  }

  listActiveHarassments(botId: string, now = Date.now()): StoredUserHarassment[] {
    const rows = this.db
      .prepare(
        `SELECT bot_id, room_id, user_id, annoyance, muted_until, warned, updated_at
         FROM user_harassment
         WHERE bot_id = ? AND (annoyance > 0.1 OR muted_until > ?)
         ORDER BY muted_until DESC, annoyance DESC
         LIMIT 20`,
      )
      .all(botId, now) as Array<{
      bot_id: string;
      room_id: string;
      user_id: string;
      annoyance: number;
      muted_until: number;
      warned: number;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      botId: r.bot_id,
      roomId: r.room_id,
      userId: r.user_id,
      annoyance: r.annoyance,
      mutedUntil: r.muted_until,
      warned: Boolean(r.warned),
      updatedAt: r.updated_at,
    }));
  }

  resetBot(botId: string): void {
    this.db.prepare("DELETE FROM bot_energy WHERE bot_id = ?").run(botId);
    this.db.prepare("DELETE FROM user_harassment WHERE bot_id = ?").run(botId);
    this.energyCache.delete(botId);
    const prefix = `${botId}\0`;
    for (const k of this.harassmentCache.keys()) {
      if (k.startsWith(prefix)) this.harassmentCache.delete(k);
    }
  }

  getWeatherState(key: string): StoredWeatherState | null {
    const cached = this.weatherCache.get(key);
    if (cached !== undefined) return cached;
    const row = this.db
      .prepare(
        `SELECT key, location, latitude, longitude, condition, prev_condition,
                temp_c, apparent_c, humidity, wind_kmh, transition, transition_until, updated_at
         FROM bot_weather WHERE key = ?`,
      )
      .get(key) as
      | {
          key: string;
          location: string;
          latitude: number;
          longitude: number;
          condition: string;
          prev_condition: string;
          temp_c: number;
          apparent_c: number;
          humidity: number;
          wind_kmh: number;
          transition: string;
          transition_until: number;
          updated_at: number;
        }
      | undefined;
    const res = row
      ? {
          key: row.key,
          location: row.location,
          latitude: row.latitude,
          longitude: row.longitude,
          condition: row.condition,
          prevCondition: row.prev_condition,
          tempC: row.temp_c,
          apparentC: row.apparent_c,
          humidity: row.humidity,
          windKmh: row.wind_kmh,
          transition: row.transition,
          transitionUntil: row.transition_until,
          updatedAt: row.updated_at,
        }
      : null;
    this.weatherCache.set(key, res);
    return res;
  }

  saveWeatherState(state: StoredWeatherState): void {
    this.db
      .prepare(
        `INSERT INTO bot_weather (
           key, location, latitude, longitude, condition, prev_condition,
           temp_c, apparent_c, humidity, wind_kmh, transition, transition_until, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           location = excluded.location,
           latitude = excluded.latitude,
           longitude = excluded.longitude,
           condition = excluded.condition,
           prev_condition = excluded.prev_condition,
           temp_c = excluded.temp_c,
           apparent_c = excluded.apparent_c,
           humidity = excluded.humidity,
           wind_kmh = excluded.wind_kmh,
           transition = excluded.transition,
           transition_until = excluded.transition_until,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.key,
        state.location,
        state.latitude,
        state.longitude,
        state.condition,
        state.prevCondition,
        state.tempC,
        state.apparentC,
        state.humidity,
        state.windKmh,
        state.transition,
        state.transitionUntil,
        state.updatedAt,
      );
    this.weatherCache.set(state.key, { ...state });
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
