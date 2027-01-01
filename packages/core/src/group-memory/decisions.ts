import type { DatabaseSync } from "node:sqlite";
import { compatibleIssue, describeIssue, excerpt } from "./input.js";

export class Decisions {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS group_decisions (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER, prior INTEGER, approved INTEGER,
      UNIQUE(scope,source,text)
    );
    CREATE INDEX IF NOT EXISTS decision_scope ON group_decisions(scope,status,id);`);
  }

  propose(scope: string, text: string, source: string, days = 30) {
    const clean = excerpt(text, 400);
    if (!clean || clean.includes("[redacted]")) return false;
    const now = Date.now();
    return this.db.prepare(`INSERT OR IGNORE INTO group_decisions(scope,text,source,status,created,expires)
      VALUES(?,?,?,'pending',?,?)`).run(scope, clean, source, now, now + days * 86400000).changes > 0;
  }

  active(scope: string, query: string) {
    const issue = describeIssue(query);
    const keywords = new Set(query.toLowerCase().match(/[a-z0-9_-]{3,}|[一-龥]{2}/g));
    return this.db.prepare(`SELECT id,text,source,expires FROM group_decisions
      WHERE scope=? AND status='active' AND (expires IS NULL OR expires>?) ORDER BY id DESC`)
      .all(scope, Date.now()).flatMap((note) => {
        const text = String(note.text).toLowerCase();
        const target = describeIssue(text);
        if (!compatibleIssue(target, issue)) return [];
        const score = (target.subject ? 5 : 0) + [...keywords].filter((key) => text.includes(key)).length;
        return [{ note, score }];
      }).sort((a, b) => b.score - a.score).slice(0, 5).map(({ note }) => note);
  }

  list(scope: string) {
    return this.db.prepare(`SELECT id,text,source,created,expires,prior,approved,
      CASE WHEN expires<=? AND status!='retired' THEN 'expired' ELSE status END AS state
      FROM group_decisions WHERE scope=? ORDER BY CASE state WHEN 'pending' THEN 0 WHEN 'active' THEN 1 ELSE 2 END,id DESC LIMIT 80`)
      .all(Date.now(), scope);
  }

  change(scope: string, action: string, params: Record<string, unknown>) {
    const id = Number(params.id);
    if (!Number.isSafeInteger(id)) throw new Error("Missing decision id");
    const row = this.db.prepare("SELECT * FROM group_decisions WHERE scope=? AND id=?").get(scope, id);
    const now = Date.now();
    if (!row || row.status === "retired" || (row.expires && Number(row.expires) <= now)) {
      throw new Error("决定已失效，请刷新");
    }
    const days = Number(params.days ?? 0);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("Invalid expiry");
    const until = days ? now + days * 86400000 : null;
    if (action === "approve" && row.status === "pending") {
      this.db.prepare("UPDATE group_decisions SET status='active',approved=?,expires=? WHERE id=?").run(now, until, id);
      return;
    }
    if (action === "retire") {
      this.db.prepare("UPDATE group_decisions SET status='retired' WHERE id=?").run(id);
      return;
    }
    if (action !== "replace") throw new Error("Invalid decision change");
    const text = excerpt(String(params.text ?? ""), 400);
    if (!text || String(params.text).length > 400 || text.includes("[redacted]") || text === row.text) throw new Error("请输入新的非敏感内容");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE group_decisions SET status='retired' WHERE id=?").run(id);
      this.db.prepare(`INSERT INTO group_decisions(scope,text,source,status,created,expires,prior,approved)
        VALUES(?,?,?,'active',?,?,?,?)`).run(scope, text, "owner:" + id, now, until, id, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
