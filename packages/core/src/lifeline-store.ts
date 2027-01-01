import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ReasoningEffort } from "@mizar/sdk";

import { parseReasoningEffort, type ModelSelection } from "./bot-config/values.js";
import type { LifelineSegment, LifelineState } from "./lifeline.js";
import {
  initializeChatIndexSchema,
  LIFELINE_DB_SCHEMA_VERSION,
  validateChatIndexSchema,
} from "./chat-index.js";

export class LifelineStore {
  private readonly db: DatabaseSync;
  private readonly lifelineCache = new Map<string, LifelineState | null>();
  private readonly modelCache = new Map<string, ModelSelection | null>();
  private readonly effortCache = new Map<string, ReasoningEffort | null>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    try {
      this.initializeSchema(db);
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA temp_store = MEMORY;");
      db.exec("PRAGMA cache_size = -16000;");
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
    this.db = db;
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

  private initializeSchema(db: DatabaseSync): void {
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
    const objects = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger','view') AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    if (version === 0 && objects.length === 0) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`
      CREATE TABLE IF NOT EXISTS lifelines (
        lifeline_key TEXT PRIMARY KEY,
        engine TEXT NOT NULL,
        active_session_id TEXT NOT NULL,
        active_part_number INTEGER NOT NULL DEFAULT 1,
        active_started_at INTEGER NOT NULL,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lifeline_segments (
        lifeline_key TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        engine TEXT NOT NULL,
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

      CREATE TABLE IF NOT EXISTS delegated_attempts (
        work_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (work_id, attempt_id)
      );
    `);
        initializeChatIndexSchema(db);
        db.exec(`PRAGMA user_version = ${LIFELINE_DB_SCHEMA_VERSION};`);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return;
    }
    if (version !== LIFELINE_DB_SCHEMA_VERSION) {
      throw new Error(`Lifeline database schema version ${version} is incompatible with supported version ${LIFELINE_DB_SCHEMA_VERSION}; refusing to modify existing data`);
    }
    const have = new Set(objects.filter((o) => o.name).map((o) => o.name));
    const required = ["lifelines", "lifeline_segments", "lifeline_models", "delegated_attempts"];
    for (const table of required) {
      if (!have.has(table)) {
        throw new Error(`Lifeline database is missing required table ${table} for schema version ${LIFELINE_DB_SCHEMA_VERSION}; refusing to modify existing data`);
      }
    }
    validateChatIndexSchema(db);
  }

  getLifeline(lifelineKey: string): LifelineState | undefined {
    const cached = this.lifelineCache.get(lifelineKey);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    const row = this.db
      .prepare(
        "SELECT lifeline_key, engine, active_session_id, active_part_number, active_started_at, compaction_count FROM lifelines WHERE lifeline_key = ?",
      )
      .get(lifelineKey) as
      | {
          lifeline_key: string;
          engine: LifelineState["engine"];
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
        "SELECT engine, session_id, part_number, started_at, ended_at, reason, has_handoff_note FROM lifeline_segments WHERE lifeline_key = ? ORDER BY part_number ASC",
      )
      .all(lifelineKey) as Array<{
      engine: LifelineSegment["engine"];
      session_id: string;
      part_number: number;
      started_at: number;
      ended_at: number;
      reason: LifelineSegment["reason"];
      has_handoff_note: number;
    }>;

    const state: LifelineState = {
      lifelineKey: row.lifeline_key,
      engine: row.engine,
      activeSessionId: row.active_session_id,
      activePartNumber: row.active_part_number,
      activeStartedAtMs: row.active_started_at,
      compactionCount: row.compaction_count ?? 0,
      segments: segRows.map((s) => ({
        engine: s.engine,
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
              "SELECT lifeline_key, engine, active_session_id, active_part_number, active_started_at, compaction_count, updated_at FROM lifelines WHERE lifeline_key LIKE ? ORDER BY updated_at DESC",
            )
            .all(`${prefix}%`)
        : this.db
            .prepare(
              "SELECT lifeline_key, engine, active_session_id, active_part_number, active_started_at, compaction_count, updated_at FROM lifelines ORDER BY updated_at DESC",
            )
            .all()
    ) as Array<{
      lifeline_key: string;
      engine: LifelineState["engine"];
      active_session_id: string;
      active_part_number: number;
      active_started_at: number;
      compaction_count: number;
      updated_at: number;
    }>;

    return rows.map((row) => {
      const segRows = this.db
        .prepare(
          "SELECT engine, session_id, part_number, started_at, ended_at, reason, has_handoff_note FROM lifeline_segments WHERE lifeline_key = ? ORDER BY part_number ASC",
        )
        .all(row.lifeline_key) as Array<{
        engine: LifelineSegment["engine"];
        session_id: string;
        part_number: number;
        started_at: number;
        ended_at: number;
        reason: LifelineSegment["reason"];
        has_handoff_note: number;
      }>;
      return {
        lifelineKey: row.lifeline_key,
        engine: row.engine,
        activeSessionId: row.active_session_id,
        activePartNumber: row.active_part_number,
        activeStartedAtMs: row.active_started_at,
        compactionCount: row.compaction_count ?? 0,
        updatedAtMs: row.updated_at,
        segments: segRows.map((s) => ({
          engine: s.engine,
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

  findActiveLifelineBySession(engineId: string, sessionId: string): LifelineState | undefined {
    const row = this.db
      .prepare("SELECT lifeline_key FROM lifelines WHERE engine = ? AND active_session_id = ? LIMIT 1")
      .get(engineId, sessionId) as { lifeline_key: string } | undefined;
    return row ? this.getLifeline(row.lifeline_key) : undefined;
  }

  claimDelegatedAttempt(workId: string, attemptId: string): "claimed" | "cancelled" | "already_started" | "invalid" {
    const work = workId.trim();
    const attempt = attemptId.trim();
    if (!work || !attempt) return "invalid";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT status FROM delegated_attempts WHERE work_id = ? AND attempt_id = ?")
        .get(work, attempt) as { status?: string } | undefined;
      if (row?.status === "cancelled" || row?.status === "cancelling") {
        this.db.exec("COMMIT");
        return "cancelled";
      }
      if (row) {
        this.db.exec("COMMIT");
        return "already_started";
      }
      this.db
        .prepare(
          "INSERT INTO delegated_attempts (work_id, attempt_id, status, updated_at) VALUES (?, ?, 'running', ?)",
        )
        .run(work, attempt, Date.now());
      this.db.exec("COMMIT");
      return "claimed";
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recordDelegatedAttemptCancelled(workId: string, attemptId: string): { recorded: boolean; wasRunning: boolean; unknown: boolean; status: string | null } {
    const work = workId.trim();
    const attempt = attemptId.trim();
    if (!work || !attempt) return { recorded: false, wasRunning: false, unknown: false, status: null };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT status FROM delegated_attempts WHERE work_id = ? AND attempt_id = ?")
        .get(work, attempt) as { status?: string } | undefined;
      if (!row) {
        this.db
          .prepare(
            "INSERT INTO delegated_attempts (work_id, attempt_id, status, updated_at) VALUES (?, ?, 'cancelled', ?)",
          )
          .run(work, attempt, Date.now());
        this.db.exec("COMMIT");
        return { recorded: true, wasRunning: false, unknown: false, status: "cancelled" };
      }
      if (row.status === "cancelled") {
        this.db.exec("COMMIT");
        return { recorded: false, wasRunning: false, unknown: false, status: "cancelled" };
      }
      if (row.status === "cancelling") {
        this.db.exec("COMMIT");
        return { recorded: false, wasRunning: true, unknown: false, status: "cancelling" };
      }
      if (row.status === "running") {
        this.db
          .prepare(
            "UPDATE delegated_attempts SET status = 'cancelling', updated_at = ? WHERE work_id = ? AND attempt_id = ?",
          )
          .run(Date.now(), work, attempt);
        this.db.exec("COMMIT");
        return { recorded: true, wasRunning: true, unknown: false, status: "cancelling" };
      }
      this.db.exec("COMMIT");
      const status = typeof row.status === "string" && row.status ? row.status : null;
      return { recorded: false, wasRunning: false, unknown: status === "unknown", status };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getDelegatedAttemptStatus(workId: string, attemptId: string): string | null {
    const work = workId.trim();
    const attempt = attemptId.trim();
    if (!work || !attempt) return null;
    const row = this.db
      .prepare("SELECT status FROM delegated_attempts WHERE work_id = ? AND attempt_id = ?")
      .get(work, attempt) as { status?: string } | undefined;
    return typeof row?.status === "string" && row.status ? row.status : null;
  }

  finalizeDelegatedAttemptCancelled(workId: string, attemptId: string): boolean {
    const work = workId.trim();
    const attempt = attemptId.trim();
    if (!work || !attempt) return false;
    const res = this.db
      .prepare(
        "UPDATE delegated_attempts SET status = 'cancelled', updated_at = ? WHERE work_id = ? AND attempt_id = ? AND status IN ('running', 'cancelling')",
      )
      .run(Date.now(), work, attempt);
    return Number(res.changes ?? 0) > 0;
  }

  finishDelegatedAttempt(workId: string, attemptId: string): boolean {
    const work = workId.trim();
    const attempt = attemptId.trim();
    if (!work || !attempt) return false;
    const res = this.db
      .prepare(
        "UPDATE delegated_attempts SET status = CASE status WHEN 'cancelling' THEN 'cancelled' ELSE 'finished' END, updated_at = ? WHERE work_id = ? AND attempt_id = ? AND status IN ('running', 'cancelling')",
      )
      .run(Date.now(), work, attempt);
    return Number(res.changes ?? 0) > 0;
  }

  markInterruptedDelegatedAttempts(): number {
    const res = this.db
      .prepare(
        "UPDATE delegated_attempts SET status = 'unknown', updated_at = ? WHERE status IN ('running', 'cancelling')",
      )
      .run(Date.now());
    return Number(res.changes ?? 0);
  }

  saveLifeline(state: LifelineState): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO lifelines (lifeline_key, engine, active_session_id, active_part_number, active_started_at, compaction_count, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(lifeline_key) DO UPDATE SET
             engine = excluded.engine,
             active_session_id = excluded.active_session_id,
             active_part_number = excluded.active_part_number,
             active_started_at = excluded.active_started_at,
             compaction_count = excluded.compaction_count,
             updated_at = excluded.updated_at`,
        )
        .run(
          state.lifelineKey,
          state.engine,
          state.activeSessionId,
          state.activePartNumber,
          state.activeStartedAtMs,
          state.compactionCount ?? 0,
          now,
        );

      const upsertSeg = this.db.prepare(
        `INSERT OR REPLACE INTO lifeline_segments
           (lifeline_key, part_number, engine, session_id, started_at, ended_at, reason, has_handoff_note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const seg of state.segments) {
        upsertSeg.run(
          state.lifelineKey,
          seg.partNumber,
          seg.engine,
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

  getModelSelection(key: string): ModelSelection | undefined {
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

  getReasoningEffort(key: string): ReasoningEffort | undefined {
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
    key: string,
    effort: ReasoningEffort | null,
  ): void {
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

  setModelSelection(key: string, selection: ModelSelection | null): void {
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
