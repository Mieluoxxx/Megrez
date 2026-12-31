import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

export class ControlApprovals {
  private readonly pending = new Map<string, (allow: boolean) => void>();

  ask(res: ServerResponse, reason: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || res.destroyed || res.writableEnded) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise((resolve) => {
      const finish = (allow: boolean) => {
        this.pending.delete(id);
        res.off("close", deny);
        signal.removeEventListener("abort", deny);
        if (!res.destroyed && !res.writableEnded) {
          res.write(JSON.stringify({ type: "approval_closed", id }) + "\n");
        }
        resolve(allow);
      };
      const deny = () => finish(false);
      this.pending.set(id, finish);
      signal.addEventListener("abort", deny, { once: true });
      res.once("close", deny);
      res.write(JSON.stringify({ type: "approval", id, reason }) + "\n");
    });
  }

  answer(id: string, allow: boolean) {
    const finish = this.pending.get(id);
    if (!finish) return false;
    finish(allow);
    return true;
  }
}
