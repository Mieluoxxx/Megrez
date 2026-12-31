import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type WorkStatus =
  | "open"
  | "waiting_ask"
  | "completed"
  | "cancelled"
  | "failed";

export interface DelegatedWorkRecord {
  id: string;
  batchId: string;
  callerBotId: string;
  calleeBotId: string;
  callerLifelineKey: string;
  goal: string;
  deliverTo: "me" | "user";
  status: WorkStatus;
  askCount: number;
  question: string | null;
  answer: string | null;
  resultText: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  settledAtMs: number | null;
}

export interface BotNoteRecord {
  id: string;
  targetBotId: string;
  fromBotId: string;
  note: string;
  createdAtMs: number;
}

export interface TeamGroupRecord {
  id: string;
  platform: string;
  channelId: string;
  name: string;
  memberCount: number | null;
  defaultBotId: string | null;
  updatedAtMs: number;
}

const MAX_ASK_BACK_ROUNDS = 2;

export class CoordinationStore {
  private readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly workChangeListeners = new Set<(work: DelegatedWorkRecord) => void>();

  onWorkChange(cb: (work: DelegatedWorkRecord) => void): () => void {
    this.workChangeListeners.add(cb);
    return () => {
      this.workChangeListeners.delete(cb);
    };
  }

  private emitWorkChange(work: DelegatedWorkRecord | null | undefined): void {
    if (!work || this.workChangeListeners.size === 0) return;
    for (const cb of this.workChangeListeners) {
      try {
        cb(work);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS coord_seq (
        name TEXT PRIMARY KEY,
        val INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS works (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        caller_bot_id TEXT NOT NULL,
        callee_bot_id TEXT NOT NULL,
        caller_lifeline_key TEXT NOT NULL,
        goal TEXT NOT NULL,
        deliver_to TEXT NOT NULL DEFAULT 'me',
        status TEXT NOT NULL DEFAULT 'open',
        ask_count INTEGER NOT NULL DEFAULT 0,
        question TEXT,
        answer TEXT,
        result_text TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_works_callee_status
        ON works(callee_bot_id, status);
      CREATE INDEX IF NOT EXISTS idx_works_caller_batch
        ON works(caller_bot_id, batch_id);

      CREATE TABLE IF NOT EXISTS bot_notes (
        id TEXT PRIMARY KEY,
        target_bot_id TEXT NOT NULL,
        from_bot_id TEXT NOT NULL,
        note TEXT NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_notes_target_consumed
        ON bot_notes(target_bot_id, consumed, created_at);

      CREATE TABLE IF NOT EXISTS team_bots (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS team_groups (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        name TEXT NOT NULL,
        member_count INTEGER,
        default_bot_id TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  private nextWorkId(): string {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT val FROM coord_seq WHERE name = 'work'")
        .get() as { val?: number } | undefined;
      const next = (row?.val ?? 0) + 1;
      this.db
        .prepare(
          "INSERT INTO coord_seq(name, val) VALUES('work', ?) ON CONFLICT(name) DO UPDATE SET val = excluded.val",
        )
        .run(next);
      this.db.exec("COMMIT");
      return `W${next}`;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private mapWork(row: Record<string, unknown>): DelegatedWorkRecord {
    return {
      id: String(row.id),
      batchId: String(row.batch_id),
      callerBotId: String(row.caller_bot_id),
      calleeBotId: String(row.callee_bot_id),
      callerLifelineKey: String(row.caller_lifeline_key),
      goal: String(row.goal),
      deliverTo: row.deliver_to === "user" ? "user" : "me",
      status: String(row.status) as WorkStatus,
      askCount: Number(row.ask_count ?? 0),
      question: typeof row.question === "string" ? row.question : null,
      answer: typeof row.answer === "string" ? row.answer : null,
      resultText: typeof row.result_text === "string" ? row.result_text : null,
      createdAtMs: Number(row.created_at),
      updatedAtMs: Number(row.updated_at),
      settledAtMs:
        typeof row.settled_at === "number" ? row.settled_at : null,
    };
  }

  /** Detect directed delegation cycle (callee -> ... -> caller) over open/waiting works */
  wouldCreateCycle(callerBotId: string, calleeBotId: string): boolean {
    if (callerBotId === calleeBotId) return true;
    const activeRows = this.db
      .prepare(
        "SELECT caller_bot_id, callee_bot_id FROM works WHERE status IN ('open', 'waiting_ask') AND deliver_to = 'me'",
      )
      .all() as Array<{ caller_bot_id: string; callee_bot_id: string }>;

    const adj = new Map<string, string[]>();
    for (const r of activeRows) {
      const list = adj.get(r.caller_bot_id) ?? [];
      list.push(r.callee_bot_id);
      adj.set(r.caller_bot_id, list);
    }

    const visited = new Set<string>();
    const stack = [calleeBotId];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === callerBotId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of adj.get(cur) ?? []) {
        stack.push(next);
      }
    }
    return false;
  }

  createWork(opts: {
    batchId?: string;
    callerBotId: string;
    calleeBotId: string;
    callerLifelineKey: string;
    goal: string;
    deliverTo?: "me" | "user";
  }): DelegatedWorkRecord {
    const id = this.nextWorkId();
    const now = Date.now();
    const batchId = opts.batchId ?? `B-${id}`;
    const deliverTo = opts.deliverTo === "user" ? "user" : "me";
    this.db
      .prepare(`
        INSERT INTO works
          (id, batch_id, caller_bot_id, callee_bot_id, caller_lifeline_key, goal, deliver_to, status, ask_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 0, ?, ?)
      `)
      .run(
        id,
        batchId,
        opts.callerBotId,
        opts.calleeBotId,
        opts.callerLifelineKey,
        opts.goal,
        deliverTo,
        now,
        now,
      );
    return this.getWork(id)!;
  }

  getWork(id: string): DelegatedWorkRecord | null {
    const row = this.db
      .prepare("SELECT * FROM works WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWork(row) : null;
  }

  listOpenWorksForBot(calleeBotId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM works WHERE callee_bot_id = ? AND status IN ('open', 'waiting_ask') ORDER BY created_at ASC",
      )
      .all(calleeBotId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listOpenWorksByCaller(callerBotId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM works WHERE caller_bot_id = ? AND status IN ('open', 'waiting_ask') ORDER BY created_at ASC",
      )
      .all(callerBotId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listAllOpenWorks(): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM works WHERE status IN ('open', 'waiting_ask') ORDER BY created_at ASC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  listBatchWorks(batchId: string): DelegatedWorkRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM works WHERE batch_id = ? ORDER BY created_at ASC")
      .all(batchId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWork(r));
  }

  markWaitingAsk(
    workId: string,
    question: string,
  ): { ok: true; work: DelegatedWorkRecord } | { ok: false; error: string } {
    const work = this.getWork(workId);
    if (!work) return { ok: false, error: `Work ${workId} not found.` };
    if (work.status !== "open") {
      return { ok: false, error: `Work ${workId} is not open (status=${work.status}).` };
    }
    if (work.askCount >= MAX_ASK_BACK_ROUNDS) {
      return {
        ok: false,
        error: `Work ${workId} has already reached the maximum of ${MAX_ASK_BACK_ROUNDS} ask_back rounds. Finish with your best effort or report the blocker clearly.`,
      };
    }
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE works SET status = 'waiting_ask', ask_count = ask_count + 1, question = ?, updated_at = ? WHERE id = ?",
      )
      .run(question, now, workId);
    const updated = this.getWork(workId)!;
    this.emitWorkChange(updated);
    return { ok: true, work: updated };
  }

  answerAsk(
    workId: string,
    answer: string,
  ): { ok: true; work: DelegatedWorkRecord } | { ok: false; error: string } {
    const work = this.getWork(workId);
    if (!work) return { ok: false, error: `Work ${workId} not found.` };
    if (work.status !== "waiting_ask") {
      return {
        ok: false,
        error: `Work ${workId} is not waiting for an answer (status=${work.status}).`,
      };
    }
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE works SET status = 'open', answer = ?, updated_at = ? WHERE id = ?",
      )
      .run(answer, now, workId);
    const updated = this.getWork(workId)!;
    this.emitWorkChange(updated);
    return { ok: true, work: updated };
  }

  /** Atomically settle a work once; returns whether this call won settlement + whether the batch barrier hit 0 */
  settleWork(
    workId: string,
    status: "completed" | "cancelled" | "failed",
    resultText?: string,
  ): {
    settled: boolean;
    work: DelegatedWorkRecord | null;
    batchCompleted: boolean;
    batchWorks: DelegatedWorkRecord[];
  } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getWork(workId);
      if (
        !existing ||
        (existing.status !== "open" && existing.status !== "waiting_ask")
      ) {
        this.db.exec("COMMIT");
        return {
          settled: false,
          work: existing,
          batchCompleted: false,
          batchWorks: [],
        };
      }
      const now = Date.now();
      this.db
        .prepare(
          "UPDATE works SET status = ?, result_text = ?, updated_at = ?, settled_at = ? WHERE id = ?",
        )
        .run(status, resultText ?? null, now, now, workId);

      const batchWorks = this.listBatchWorks(existing.batchId);
      const stillOpen = batchWorks.some(
        (w) => w.status === "open" || w.status === "waiting_ask",
      );
      this.db.exec("COMMIT");
      const updated = this.getWork(workId);
      this.emitWorkChange(updated);
      return {
        settled: true,
        work: updated,
        batchCompleted: !stillOpen,
        batchWorks,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // ---- Zero-wake silent Bot notes (note_bot) ----

  addNote(targetBotId: string, fromBotId: string, note: string): BotNoteRecord {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO bot_notes(id, target_bot_id, from_bot_id, note, consumed, created_at) VALUES(?, ?, ?, ?, 0, ?)",
      )
      .run(id, targetBotId, fromBotId, note, now);
    return { id, targetBotId, fromBotId, note, createdAtMs: now };
  }

  consumeNotes(targetBotId: string): BotNoteRecord[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM bot_notes WHERE target_bot_id = ? AND consumed = 0 ORDER BY created_at ASC",
        )
        .all(targetBotId) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        this.db
          .prepare(
            "UPDATE bot_notes SET consumed = 1 WHERE target_bot_id = ? AND consumed = 0",
          )
          .run(targetBotId);
      }
      this.db.exec("COMMIT");
      return rows.map((r) => ({
        id: String(r.id),
        targetBotId: String(r.target_bot_id),
        fromBotId: String(r.from_bot_id),
        note: String(r.note),
        createdAtMs: Number(r.created_at),
      }));
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  countUnreadNotes(targetBotId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM bot_notes WHERE target_bot_id = ? AND consumed = 0",
      )
      .get(targetBotId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  upsertPersistedBot(id: string, config: unknown): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_bots (id, config_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           config_json = excluded.config_json,
           updated_at = excluded.updated_at`,
      )
      .run(id, JSON.stringify(config), now);
  }

  listPersistedBots<T = Record<string, unknown>>(): T[] {
    const rows = this.db
      .prepare("SELECT config_json FROM team_bots ORDER BY updated_at ASC")
      .all() as Array<{ config_json?: string }>;
    const out: T[] = [];
    for (const r of rows) {
      if (!r.config_json) continue;
      try {
        out.push(JSON.parse(r.config_json) as T);
      } catch {
        // ignore corrupt row
      }
    }
    return out;
  }

  deletePersistedBot(id: string): boolean {
    const res = this.db
      .prepare("DELETE FROM team_bots WHERE id = ?")
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  upsertTeamGroup(group: {
    id: string;
    platform: string;
    channelId: string;
    name: string;
    memberCount?: number | null;
    defaultBotId?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO team_groups (id, platform, channel_id, name, member_count, default_bot_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = CASE WHEN excluded.name != '' THEN excluded.name ELSE team_groups.name END,
           member_count = COALESCE(excluded.member_count, team_groups.member_count),
           default_bot_id = COALESCE(excluded.default_bot_id, team_groups.default_bot_id),
           updated_at = excluded.updated_at`,
      )
      .run(
        group.id,
        group.platform,
        group.channelId,
        group.name,
        group.memberCount ?? null,
        group.defaultBotId ?? null,
        now,
      );
  }

  getTeamGroup(id: string): TeamGroupRecord | undefined {
    const r = this.db
      .prepare(
        "SELECT id, platform, channel_id, name, member_count, default_bot_id, updated_at FROM team_groups WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          platform: string;
          channel_id: string;
          name: string;
          member_count: number | null;
          default_bot_id: string | null;
          updated_at: number;
        }
      | undefined;
    if (!r) return undefined;
    return {
      id: r.id,
      platform: r.platform,
      channelId: r.channel_id,
      name: r.name,
      memberCount: typeof r.member_count === "number" ? r.member_count : null,
      defaultBotId: r.default_bot_id ?? null,
      updatedAtMs: r.updated_at,
    };
  }

  listTeamGroups(): TeamGroupRecord[] {
    const rows = this.db
      .prepare(
        "SELECT id, platform, channel_id, name, member_count, default_bot_id, updated_at FROM team_groups ORDER BY platform ASC, channel_id ASC",
      )
      .all() as Array<{
      id: string;
      platform: string;
      channel_id: string;
      name: string;
      member_count: number | null;
      default_bot_id: string | null;
      updated_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      channelId: r.channel_id,
      name: r.name,
      memberCount: typeof r.member_count === "number" ? r.member_count : null,
      defaultBotId: r.default_bot_id ?? null,
      updatedAtMs: r.updated_at,
    }));
  }
}
