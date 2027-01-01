import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type GlobalMemoryScope = "global";

export interface ControlPlaneMemoryEntry {
  id: string;
  scope: GlobalMemoryScope;
  topic: string;
  text: string;
  tags: string[];
  pinned: boolean;
  untilMs: number | null;
  rev: number;
  updatedBy: string;
  updatedAt: number;
  deleted: boolean;
}

export interface ControlPlaneMemoryProposal {
  id: string;
  fromBot: string;
  targetScope: GlobalMemoryScope;
  action: "add" | "replace" | "forget";
  topic: string;
  text: string;
  matchText: string | null;
  tags: string[];
  reason: string;
  status: "pending" | "approved" | "rejected";
  reviewedBy: string | null;
  createdAt: number;
  reviewedAt: number | null;
}

export interface MutateSharedMemoryInput {
  action: "add" | "replace" | "forget" | "pin" | "tidy";
  scope?: string;
  id?: string;
  match?: string;
  topic?: string;
  text?: string;
  tags?: string[];
  pinned?: boolean;
  until?: string | number | null;
  actor?: string;
}

function parseGlobalScope(raw: unknown): GlobalMemoryScope {
  if (raw === undefined) return "global";
  if (typeof raw === "string" && raw.trim().toLowerCase() === "global") return "global";
  throw new Error("Unsupported memory scope " + JSON.stringify(raw) + ". Only global is supported.");
}

function normalizeTopic(raw?: string): string {
  const s = String(raw ?? "").trim().toLowerCase().replace(/^#+/, "");
  if (!s || s === "memory" || s === "main" || s === "core") return "";
  return s.replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function normalizeTags(raw?: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    const clean = String(item ?? "")
      .trim()
      .replace(/^#+/, "")
      .toLowerCase();
    if (clean && clean.length <= 32) out.add(clean);
    if (out.size >= 8) break;
  }
  return Array.from(out);
}

function parseUntilMs(raw?: string | number | null): number | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? Date.parse(`${trimmed}T23:59:59.999Z`)
    : Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function canonicalEntryId(scope: GlobalMemoryScope, topic: string, text: string): string {
  return createHash("sha256")
    .update(`${scope}\0${topic}\0${text.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 12);
}

export class ControlPlaneMemoryStore {
  constructor(private readonly db: DatabaseSync) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cp_memory_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        until_ms INTEGER,
        rev INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_cp_mem_scope_rev ON cp_memory_entries(scope, deleted, rev);

      CREATE TABLE IF NOT EXISTS cp_memory_proposals (
        id TEXT PRIMARY KEY,
        from_bot TEXT NOT NULL,
        target_scope TEXT NOT NULL,
        action TEXT NOT NULL,
        topic TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        match_text TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cp_mem_prop_status ON cp_memory_proposals(status, created_at);
    `);

    const existing = this.db
      .prepare("SELECT value FROM cp_meta WHERE key = 'memory_rev'")
      .get() as { value?: string } | undefined;
    if (!existing?.value) {
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('memory_rev', '0', ?)")
        .run(Date.now());
    }
    const legacyEntries = this.db
      .prepare("SELECT COUNT(*) AS c FROM cp_memory_entries WHERE scope != 'global'")
      .get() as { c?: number } | undefined;
    if (Number(legacyEntries?.c ?? 0) > 0) {
      throw new Error("Legacy global memory scopes found; refusing to rewrite or hide stored rows.");
    }
    const legacyProposals = this.db
      .prepare("SELECT COUNT(*) AS c FROM cp_memory_proposals WHERE target_scope != 'global'")
      .get() as { c?: number } | undefined;
    if (Number(legacyProposals?.c ?? 0) > 0) {
      throw new Error("Legacy global memory proposal scopes found; refusing to rewrite or hide stored rows.");
    }
  }

  getMemoryRev(): number {
    const row = this.db
      .prepare("SELECT value FROM cp_meta WHERE key = 'memory_rev'")
      .get() as { value?: string } | undefined;
    const n = Number(row?.value ?? 0);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  }

  private bumpMemoryRev(): number {
    const next = this.getMemoryRev() + 1;
    this.db
      .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('memory_rev', ?, ?)")
      .run(String(next), Date.now());
    return next;
  }

  private mapEntry(row: Record<string, unknown>): ControlPlaneMemoryEntry {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags_json || "[]"));
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: String(row.id),
      scope: parseGlobalScope(String(row.scope)),
      topic: String(row.topic || ""),
      text: String(row.text || ""),
      tags,
      pinned: Number(row.pinned || 0) === 1,
      untilMs: row.until_ms != null ? Number(row.until_ms) : null,
      rev: Number(row.rev || 0),
      updatedBy: String(row.updated_by || "chief"),
      updatedAt: Number(row.updated_at || 0),
      deleted: Number(row.deleted || 0) === 1,
    };
  }

  private mapProposal(row: Record<string, unknown>): ControlPlaneMemoryProposal {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags_json || "[]"));
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: String(row.id),
      fromBot: String(row.from_bot || "bot"),
      targetScope: parseGlobalScope(String(row.target_scope)),
      action: (String(row.action || "add") as "add" | "replace" | "forget"),
      topic: String(row.topic || ""),
      text: String(row.text || ""),
      matchText: row.match_text != null ? String(row.match_text) : null,
      tags,
      reason: String(row.reason || ""),
      status: (String(row.status || "pending") as "pending" | "approved" | "rejected"),
      reviewedBy: row.reviewed_by != null ? String(row.reviewed_by) : null,
      createdAt: Number(row.created_at || 0),
      reviewedAt: row.reviewed_at != null ? Number(row.reviewed_at) : null,
    };
  }

  listEntries(opts: { scope?: GlobalMemoryScope; includeDeleted?: boolean } = {}): ControlPlaneMemoryEntry[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.scope !== undefined) {
      const scope = parseGlobalScope(opts.scope);
      clauses.push("scope = ?");
      params.push(scope);
    }
    if (!opts.includeDeleted) {
      clauses.push("deleted = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT id, scope, topic, text, tags_json, pinned, until_ms, rev, updated_by, updated_at, deleted
         FROM cp_memory_entries ${where}
         ORDER BY scope ASC, topic ASC, pinned DESC, updated_at ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEntry(r));
  }

  buildSyncPayload(): {
    rev: number;
    entries: ControlPlaneMemoryEntry[];
    proposals: ControlPlaneMemoryProposal[];
  } {
    return {
      rev: this.getMemoryRev(),
      entries: this.listEntries({ includeDeleted: false }),
      proposals: this.listProposals("pending"),
    };
  }

  private findEntry(scope: GlobalMemoryScope | undefined, id?: string, match?: string): ControlPlaneMemoryEntry | null {
    if (id?.trim()) {
      const byId = this.db
        .prepare("SELECT * FROM cp_memory_entries WHERE id = ? AND deleted = 0")
        .get(id.trim()) as Record<string, unknown> | undefined;
      if (byId) {
        const entry = this.mapEntry(byId);
        if (!scope || entry.scope === scope) return entry;
      }
    }
    const needle = String(match ?? id ?? "").trim().toLowerCase();
    if (!needle) return null;
    const candidates = this.listEntries({ scope, includeDeleted: false });
    return (
      candidates.find((e) => e.id.toLowerCase() === needle)
      ?? candidates.find((e) => e.text.toLowerCase() === needle)
      ?? candidates.find((e) => e.text.toLowerCase().includes(needle))
      ?? null
    );
  }

  mutate(input: MutateSharedMemoryInput): {
    ok: boolean;
    rev: number;
    entry?: ControlPlaneMemoryEntry | null;
    changes?: number;
    reason?: string;
  } {
    const actor = String(input.actor || "chief").trim();
    const now = Date.now();

    if (input.action === "add") {
      let scope: GlobalMemoryScope;
      try {
        scope = parseGlobalScope(input.scope);
      } catch (err) {
        return { ok: false, rev: this.getMemoryRev(), reason: err instanceof Error ? err.message : String(err) };
      }
      const topic = normalizeTopic(input.topic);
      const text = String(input.text ?? "").replace(/\s+/g, " ").trim();
      if (!text) return { ok: false, rev: this.getMemoryRev(), reason: "Memory text is required" };
      if (text.length > 300) return { ok: false, rev: this.getMemoryRev(), reason: "Memory entry exceeds 300 chars" };
      const tags = normalizeTags(input.tags);
      const untilMs = parseUntilMs(input.until);
      const id = canonicalEntryId(scope, topic, text);
      const existing = this.db
        .prepare("SELECT * FROM cp_memory_entries WHERE id = ?")
        .get(id) as Record<string, unknown> | undefined;
      const rev = this.bumpMemoryRev();
      const prevTags = existing ? this.mapEntry(existing).tags : [];
      const mergedTags = Array.from(new Set([...prevTags, ...tags])).slice(0, 8);
      const pinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : (existing ? Number(existing.pinned || 0) : 0);
      this.db
        .prepare(
          `INSERT INTO cp_memory_entries (id, scope, topic, text, tags_json, pinned, until_ms, rev, updated_by, updated_at, deleted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(id) DO UPDATE SET
             text = excluded.text,
             tags_json = excluded.tags_json,
             pinned = excluded.pinned,
             until_ms = excluded.until_ms,
             rev = excluded.rev,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at,
             deleted = 0`,
        )
        .run(id, scope, topic, text, JSON.stringify(mergedTags), pinned, untilMs, rev, actor, now);
      const updated = this.db.prepare("SELECT * FROM cp_memory_entries WHERE id = ?").get(id) as Record<string, unknown>;
      return { ok: true, rev, entry: this.mapEntry(updated), changes: 1 };
    }

    if (input.action === "replace") {
      let scope: GlobalMemoryScope | undefined;
      try {
        scope = input.scope !== undefined ? parseGlobalScope(input.scope) : undefined;
      } catch (err) {
        return { ok: false, rev: this.getMemoryRev(), reason: err instanceof Error ? err.message : String(err) };
      }
      const target = this.findEntry(scope, input.id, input.match);
      if (!target) return { ok: false, rev: this.getMemoryRev(), reason: "No matching shared memory entry found" };
      const text = String(input.text ?? "").replace(/\s+/g, " ").trim();
      if (!text) return { ok: false, rev: this.getMemoryRev(), reason: "Replacement text is required" };
      const nextTopic = input.topic !== undefined ? normalizeTopic(input.topic) : target.topic;
      const nextTags = input.tags !== undefined ? normalizeTags(input.tags) : target.tags;
      const nextUntil = input.until !== undefined ? parseUntilMs(input.until) : target.untilMs;
      const nextPinned = input.pinned !== undefined ? input.pinned : target.pinned;
      const rev = this.bumpMemoryRev();
      this.db
        .prepare(
          `UPDATE cp_memory_entries
           SET topic = ?, text = ?, tags_json = ?, pinned = ?, until_ms = ?, rev = ?, updated_by = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTopic, text, JSON.stringify(nextTags), nextPinned ? 1 : 0, nextUntil, rev, actor, now, target.id);
      const updated = this.db.prepare("SELECT * FROM cp_memory_entries WHERE id = ?").get(target.id) as Record<string, unknown>;
      return { ok: true, rev, entry: this.mapEntry(updated), changes: 1 };
    }

    if (input.action === "forget") {
      let scope: GlobalMemoryScope | undefined;
      try {
        scope = input.scope !== undefined ? parseGlobalScope(input.scope) : undefined;
      } catch (err) {
        return { ok: false, rev: this.getMemoryRev(), reason: err instanceof Error ? err.message : String(err) };
      }
      const target = this.findEntry(scope, input.id, input.match);
      if (!target) return { ok: false, rev: this.getMemoryRev(), reason: "No matching shared memory entry found" };
      const rev = this.bumpMemoryRev();
      this.db
        .prepare("UPDATE cp_memory_entries SET deleted = 1, rev = ?, updated_by = ?, updated_at = ? WHERE id = ?")
        .run(rev, actor, now, target.id);
      return { ok: true, rev, entry: null, changes: 1 };
    }

    if (input.action === "pin") {
      let scope: GlobalMemoryScope | undefined;
      try {
        scope = input.scope !== undefined ? parseGlobalScope(input.scope) : undefined;
      } catch (err) {
        return { ok: false, rev: this.getMemoryRev(), reason: err instanceof Error ? err.message : String(err) };
      }
      const target = this.findEntry(scope, input.id, input.match);
      if (!target) return { ok: false, rev: this.getMemoryRev(), reason: "No matching shared memory entry found" };
      const nextPinned = input.pinned !== undefined ? Boolean(input.pinned) : !target.pinned;
      const rev = this.bumpMemoryRev();
      this.db
        .prepare("UPDATE cp_memory_entries SET pinned = ?, rev = ?, updated_by = ?, updated_at = ? WHERE id = ?")
        .run(nextPinned ? 1 : 0, rev, actor, now, target.id);
      const updated = this.db.prepare("SELECT * FROM cp_memory_entries WHERE id = ?").get(target.id) as Record<string, unknown>;
      return { ok: true, rev, entry: this.mapEntry(updated), changes: 1 };
    }

    if (input.action === "tidy") {
      let scope: GlobalMemoryScope | undefined;
      try {
        scope = input.scope !== undefined ? parseGlobalScope(input.scope) : undefined;
      } catch (err) {
        return { ok: false, rev: this.getMemoryRev(), reason: err instanceof Error ? err.message : String(err) };
      }
      const entries = this.listEntries({
        scope,
        includeDeleted: false,
      });
      let changes = 0;
      const seenNorm = new Set<string>();
      for (const e of entries) {
        const expired = !e.pinned && e.untilMs != null && e.untilMs < now;
        const normKey = `${e.scope}\0${e.text.trim().toLowerCase()}`;
        const duplicate = !e.pinned && seenNorm.has(normKey);
        if (expired || duplicate) {
          const rev = this.bumpMemoryRev();
          this.db
            .prepare("UPDATE cp_memory_entries SET deleted = 1, rev = ?, updated_by = ?, updated_at = ? WHERE id = ?")
            .run(rev, actor, now, e.id);
          changes += 1;
        } else {
          seenNorm.add(normKey);
        }
      }
      return { ok: true, rev: this.getMemoryRev(), changes };
    }

    return { ok: false, rev: this.getMemoryRev(), reason: `Unsupported action: ${String(input.action)}` };
  }

  listProposals(status: "pending" | "approved" | "rejected" | "all" = "pending"): ControlPlaneMemoryProposal[] {
    const rows = (status === "all"
      ? this.db.prepare("SELECT * FROM cp_memory_proposals ORDER BY created_at DESC LIMIT 100").all()
      : this.db
          .prepare("SELECT * FROM cp_memory_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 100")
          .all(status)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProposal(r));
  }

  submitProposal(opts: {
    fromBot: string;
    targetScope: string;
    action?: "add" | "replace" | "forget";
    topic?: string;
    text: string;
    matchText?: string;
    tags?: string[];
    reason?: string;
  }): { proposal: ControlPlaneMemoryProposal; deduplicated: boolean } {
    if (typeof opts.targetScope !== "string" || opts.targetScope.trim().toLowerCase() !== "global") {
      throw new Error("Unsupported proposal scope " + JSON.stringify(opts.targetScope) + ". Only global is supported.");
    }
    const targetScope: GlobalMemoryScope = "global";
    const action = opts.action === "replace" || opts.action === "forget" ? opts.action : "add";
    const topic = normalizeTopic(opts.topic);
    const text = String(opts.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) throw new Error("Proposal text is required");
    const matchText = opts.matchText?.trim() || null;
    const tags = normalizeTags(opts.tags);
    const reason = String(opts.reason ?? "").trim() || `${opts.fromBot} 提议更新全局记忆`;

    const pending = this.listProposals("pending");
    const dup = pending.find(
      (p) =>
        p.targetScope === targetScope
        && p.action === action
        && p.topic === topic
        && p.text.toLowerCase() === text.toLowerCase(),
    );
    if (dup) return { proposal: dup, deduplicated: true };

    const id = `mp-${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cp_memory_proposals
         (id, from_bot, target_scope, action, topic, text, match_text, tags_json, reason, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, opts.fromBot, targetScope, action, topic, text, matchText, JSON.stringify(tags), reason, now);
    const row = this.db.prepare("SELECT * FROM cp_memory_proposals WHERE id = ?").get(id) as Record<string, unknown>;
    return { proposal: this.mapProposal(row), deduplicated: false };
  }

  reviewProposal(
    id: string,
    decision: "approve" | "reject",
    reviewer: string,
    rejectReason?: string,
  ): { ok: boolean; rev: number; proposal?: ControlPlaneMemoryProposal; reason?: string } {
    const row = this.db
      .prepare("SELECT * FROM cp_memory_proposals WHERE id = ?")
      .get(id.trim()) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, rev: this.getMemoryRev(), reason: `Proposal "${id}" not found` };
    const prop = this.mapProposal(row);
    if (prop.status !== "pending") {
      return { ok: false, rev: this.getMemoryRev(), proposal: prop, reason: `Proposal already ${prop.status}` };
    }
    const now = Date.now();
    if (decision === "reject") {
      const nextReason = rejectReason?.trim() ? `${prop.reason} [rejected: ${rejectReason.trim()}]` : prop.reason;
      this.db
        .prepare("UPDATE cp_memory_proposals SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, reason = ? WHERE id = ?")
        .run(reviewer, now, nextReason, prop.id);
      const updated = this.db.prepare("SELECT * FROM cp_memory_proposals WHERE id = ?").get(prop.id) as Record<string, unknown>;
      return { ok: true, rev: this.getMemoryRev(), proposal: this.mapProposal(updated) };
    }

    const res = this.mutate({
      action: prop.action,
      scope: prop.targetScope,
      topic: prop.topic,
      text: prop.text,
      match: prop.matchText ?? prop.text,
      tags: prop.tags,
      actor: `${reviewer} (via ${prop.fromBot})`,
    });
    if (!res.ok) return { ok: false, rev: res.rev, proposal: prop, reason: res.reason };
    this.db
      .prepare("UPDATE cp_memory_proposals SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ?")
      .run(reviewer, now, prop.id);
    const updated = this.db.prepare("SELECT * FROM cp_memory_proposals WHERE id = ?").get(prop.id) as Record<string, unknown>;
    return { ok: true, rev: res.rev, proposal: this.mapProposal(updated) };
  }
}
