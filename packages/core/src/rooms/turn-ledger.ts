import type { DatabaseSync } from "node:sqlite";

type Reply = Record<string, unknown>;

export class RoomTurnLedger {
  private readonly active = new Map<string, Promise<Reply>>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS room_turn_ledger (
      delivery TEXT PRIMARY KEY, result TEXT, started INTEGER NOT NULL
    )`);
    db.prepare("DELETE FROM room_turn_ledger WHERE started<? AND result IS NOT NULL").run(Date.now() - 30 * 86400000);
  }

  async run(key: string, execute: () => Promise<Reply>): Promise<Reply> {
    const pending = this.active.get(key);
    if (pending) return pending;
    const claimed = this.db.prepare("INSERT OR IGNORE INTO room_turn_ledger(delivery,started) VALUES(?,?)").run(key, Date.now());
    if (!claimed.changes) {
      const row = this.db.prepare("SELECT result FROM room_turn_ledger WHERE delivery=?").get(key);
      if (typeof row?.result === "string") return JSON.parse(row.result) as Reply;
      return { ok: false, error: "Previous delivery interrupted; verify its outcome before retrying." };
    }
    const job = Promise.resolve().then(execute).then((reply) => {
      this.db.prepare("UPDATE room_turn_ledger SET result=? WHERE delivery=?").run(JSON.stringify(reply), key);
      return reply;
    }).finally(() => this.active.delete(key));
    this.active.set(key, job);
    return job;
  }
}
