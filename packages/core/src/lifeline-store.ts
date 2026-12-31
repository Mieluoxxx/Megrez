import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ReasoningEffort } from "@mizar/sdk";

import { resolveLegacyGatewayStateFile } from "./config.js";
import { parseReasoningEffort, resolveBotModelKey, type ModelSelection } from "./bot-config/values.js";
import type { LifelineSegment, LifelineState } from "./lifeline.js";
import { normalizeProviderModel } from "./team.js";

export class LifelineStore {
  private readonly db: DatabaseSync;
  private readonly lifelineCache = new Map<string, LifelineState | null>();
  private readonly modelCache = new Map<string, ModelSelection | null>();
  private readonly effortCache = new Map<string, ReasoningEffort | null>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -16000;");
    this.initSchema();
    if (dbPath !== ":memory:") {
      this.migrateLegacyGatewayState();
    }
  }

  getDatabase(): DatabaseSync {
    return this.db;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lifelines (
        lifeline_key TEXT PRIMARY KEY,
        active_session_id TEXT NOT NULL,
        active_part_number INTEGER NOT NULL DEFAULT 1,
        active_started_at INTEGER NOT NULL,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lifeline_segments (
        lifeline_key TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL,
        reason TEXT NOT NULL,
        has_handoff_note INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (lifeline_key, part_number)
      );

      CREATE TABLE IF NOT EXISTS lifeline_models (
        lifeline_key TEXT PRIMARY KEY,
        provider TEXT,
        model TEXT,
        reasoning_effort TEXT,
        updated_at INTEGER NOT NULL
      );
    `);

    // Safe migrations for pre-existing lifeline.sqlite
    try {
      this.db.exec(
        "ALTER TABLE lifelines ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 0",
      );
    } catch {
      // Column already exists
    }
    try {
      this.db.exec(
        "ALTER TABLE lifeline_models ADD COLUMN reasoning_effort TEXT",
      );
    } catch {
      // Column already exists
    }
    // Consolidate legacy per-group / per-channel model overrides so every Bot shares a single global model.
    this.db.exec(
      "DELETE FROM lifeline_models WHERE lifeline_key NOT LIKE 'dm:%' OR lifeline_key LIKE 'dm:%:%'",
    );
  }

  /** One-time lossless migration from legacy `~/.megrez/gateway-state.json` if DB is empty */
  private migrateLegacyGatewayState(): void {
    const existingCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM lifelines").get() as {
        c?: number;
      }
    )?.c;
    if (existingCount && existingCount > 0) return;

    const legacyPath = resolveLegacyGatewayStateFile();
    if (!existsSync(legacyPath)) return;
    try {
      const raw = JSON.parse(readFileSync(legacyPath, "utf8")) as {
        version?: number;
        lifelines?: Record<
          string,
          {
            activeSessionId: string;
            activePartNumber: number;
            activeStartedAtMs: number;
            segments?: LifelineSegment[];
          }
        >;
        conversationSessions?: Record<string, string>;
        conversationModels?: Record<string, ModelSelection>;
      };

      const now = Date.now();
      if (raw.version === 2 && raw.lifelines) {
        for (const [key, state] of Object.entries(raw.lifelines)) {
          if (!state?.activeSessionId) continue;
          this.saveLifeline({
            lifelineKey: key,
            activeSessionId: state.activeSessionId,
            activePartNumber: state.activePartNumber || 1,
            activeStartedAtMs: state.activeStartedAtMs || now,
            compactionCount: 0,
            segments: Array.isArray(state.segments) ? state.segments : [],
          });
        }
      } else if (raw.conversationSessions) {
        for (const [key, sessionId] of Object.entries(raw.conversationSessions)) {
          if (!sessionId) continue;
          this.saveLifeline({
            lifelineKey: key,
            activeSessionId: sessionId,
            activePartNumber: 1,
            activeStartedAtMs: now,
            compactionCount: 0,
            segments: [],
          });
        }
      }

      if (raw.conversationModels) {
        for (const [key, sel] of Object.entries(raw.conversationModels)) {
          if (!sel || (!sel.provider && !sel.model)) continue;
          const botKey = resolveBotModelKey(key);
          if (key === botKey || !this.getModelSelection(botKey)) {
            this.setModelSelection(botKey, sel);
          }
        }
      }
    } catch {
      // Non-fatal: ignore unreadable legacy file.
    }
  }

  getLifeline(lifelineKey: string): LifelineState | undefined {
    const cached = this.lifelineCache.get(lifelineKey);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    const row = this.db
      .prepare(
        "SELECT lifeline_key, active_session_id, active_part_number, active_started_at, compaction_count FROM lifelines WHERE lifeline_key = ?",
      )
      .get(lifelineKey) as
      | {
          lifeline_key: string;
          active_session_id: string;
          active_part_number: number;
          active_started_at: number;
          compaction_count: number;
        }
      | undefined;
    if (!row) {
      this.lifelineCache.set(lifelineKey, null);
      return undefined;
    }

    const segRows = this.db
      .prepare(
        "SELECT session_id, part_number, started_at, ended_at, reason, has_handoff_note FROM lifeline_segments WHERE lifeline_key = ? ORDER BY part_number ASC",
      )
      .all(lifelineKey) as Array<{
      session_id: string;
      part_number: number;
      started_at: number;
      ended_at: number;
      reason: LifelineSegment["reason"];
      has_handoff_note: number;
    }>;

    const state: LifelineState = {
      lifelineKey: row.lifeline_key,
      activeSessionId: row.active_session_id,
      activePartNumber: row.active_part_number,
      activeStartedAtMs: row.active_started_at,
      compactionCount: row.compaction_count ?? 0,
      segments: segRows.map((s) => ({
        sessionId: s.session_id,
        partNumber: s.part_number,
        startedAtMs: s.started_at,
        endedAtMs: s.ended_at,
        reason: s.reason,
        hasHandoffNote: s.has_handoff_note === 1,
      })),
    };
    this.lifelineCache.set(lifelineKey, state);
    return state;
  }

  listLifelines(prefix?: string): Array<LifelineState & { updatedAtMs: number }> {
    const rows = (
      prefix
        ? this.db
            .prepare(
              "SELECT lifeline_key, active_session_id, active_part_number, active_started_at, compaction_count, updated_at FROM lifelines WHERE lifeline_key LIKE ? ORDER BY updated_at DESC",
            )
            .all(`${prefix}%`)
        : this.db
            .prepare(
              "SELECT lifeline_key, active_session_id, active_part_number, active_started_at, compaction_count, updated_at FROM lifelines ORDER BY updated_at DESC",
            )
            .all()
    ) as Array<{
      lifeline_key: string;
      active_session_id: string;
      active_part_number: number;
      active_started_at: number;
      compaction_count: number;
      updated_at: number;
    }>;

    return rows.map((row) => {
      const segRows = this.db
        .prepare(
          "SELECT session_id, part_number, started_at, ended_at, reason, has_handoff_note FROM lifeline_segments WHERE lifeline_key = ? ORDER BY part_number ASC",
        )
        .all(row.lifeline_key) as Array<{
        session_id: string;
        part_number: number;
        started_at: number;
        ended_at: number;
        reason: LifelineSegment["reason"];
        has_handoff_note: number;
      }>;
      return {
        lifelineKey: row.lifeline_key,
        activeSessionId: row.active_session_id,
        activePartNumber: row.active_part_number,
        activeStartedAtMs: row.active_started_at,
        compactionCount: row.compaction_count ?? 0,
        updatedAtMs: row.updated_at,
        segments: segRows.map((s) => ({
          sessionId: s.session_id,
          partNumber: s.part_number,
          startedAtMs: s.started_at,
          endedAtMs: s.ended_at,
          reason: s.reason,
          hasHandoffNote: s.has_handoff_note === 1,
        })),
      };
    });
  }

  saveLifeline(state: LifelineState): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO lifelines (lifeline_key, active_session_id, active_part_number, active_started_at, compaction_count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(lifeline_key) DO UPDATE SET
             active_session_id = excluded.active_session_id,
             active_part_number = excluded.active_part_number,
             active_started_at = excluded.active_started_at,
             compaction_count = excluded.compaction_count,
             updated_at = excluded.updated_at`,
        )
        .run(
          state.lifelineKey,
          state.activeSessionId,
          state.activePartNumber,
          state.activeStartedAtMs,
          state.compactionCount ?? 0,
          now,
        );

      const upsertSeg = this.db.prepare(
        `INSERT OR REPLACE INTO lifeline_segments
           (lifeline_key, part_number, session_id, started_at, ended_at, reason, has_handoff_note)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const seg of state.segments) {
        upsertSeg.run(
          state.lifelineKey,
          seg.partNumber,
          seg.sessionId,
          seg.startedAtMs,
          seg.endedAtMs,
          seg.reason,
          seg.hasHandoffNote ? 1 : 0,
        );
      }
      this.db.exec("COMMIT");
      this.lifelineCache.set(state.lifelineKey, {
        ...state,
        compactionCount: state.compactionCount ?? 0,
        segments: [...state.segments],
      });
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getModelSelection(lifelineKey: string): ModelSelection | undefined {
    const key = resolveBotModelKey(lifelineKey);
    const cached = this.modelCache.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const row = this.db
      .prepare("SELECT provider, model FROM lifeline_models WHERE lifeline_key = ?")
      .get(key) as { provider: string | null; model: string | null } | undefined;
    if (!row) {
      this.modelCache.set(key, null);
      return undefined;
    }
    const sel: ModelSelection = {
      ...(row.provider ? { provider: row.provider } : {}),
      ...(row.model ? { model: row.model } : {}),
    };
    const result = sel.provider || sel.model ? sel : null;
    this.modelCache.set(key, result);
    return result ?? undefined;
  }

  getReasoningEffort(lifelineKey: string): ReasoningEffort | undefined {
    const key = resolveBotModelKey(lifelineKey);
    const cached = this.effortCache.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const row = this.db
      .prepare(
        "SELECT reasoning_effort FROM lifeline_models WHERE lifeline_key = ?",
      )
      .get(key) as { reasoning_effort: string | null } | undefined;
    const parsed = parseReasoningEffort(row?.reasoning_effort ?? undefined) ?? null;
    this.effortCache.set(key, parsed);
    return parsed ?? undefined;
  }

  setReasoningEffort(
    lifelineKey: string,
    effort: ReasoningEffort | null,
  ): void {
    const key = resolveBotModelKey(lifelineKey);
    if (!effort) {
      this.db
        .prepare(
          "UPDATE lifeline_models SET reasoning_effort = NULL, updated_at = ? WHERE lifeline_key = ?",
        )
        .run(Date.now(), key);
      this.db
        .prepare(
          "DELETE FROM lifeline_models WHERE lifeline_key = ? AND provider IS NULL AND model IS NULL AND reasoning_effort IS NULL",
        )
        .run(key);
      this.effortCache.set(key, null);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO lifeline_models (lifeline_key, provider, model, reasoning_effort, updated_at)
         VALUES (?, NULL, NULL, ?, ?)
         ON CONFLICT(lifeline_key) DO UPDATE SET
           reasoning_effort = excluded.reasoning_effort,
           updated_at = excluded.updated_at`,
      )
      .run(key, effort, Date.now());
    this.effortCache.set(key, effort);
  }

  setModelSelection(lifelineKey: string, selection: ModelSelection | null): void {
    const key = resolveBotModelKey(lifelineKey);
    if (!selection || (!selection.provider && !selection.model)) {
      this.db
        .prepare(
          "UPDATE lifeline_models SET provider = NULL, model = NULL, updated_at = ? WHERE lifeline_key = ?",
        )
        .run(Date.now(), key);
      this.db
        .prepare(
          "DELETE FROM lifeline_models WHERE lifeline_key = ? AND provider IS NULL AND model IS NULL AND reasoning_effort IS NULL",
        )
        .run(key);
      this.modelCache.set(key, null);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO lifeline_models (lifeline_key, provider, model, reasoning_effort, updated_at)
         VALUES (?, ?, ?, NULL, ?)
         ON CONFLICT(lifeline_key) DO UPDATE SET
           provider = excluded.provider,
           model = excluded.model,
           updated_at = excluded.updated_at`,
      )
      .run(
        key,
        selection.provider ?? null,
        selection.model ?? null,
        Date.now(),
      );
    this.modelCache.set(key, {
      ...(selection.provider ? { provider: selection.provider } : {}),
      ...(selection.model ? { model: selection.model } : {}),
    });
  }
}
