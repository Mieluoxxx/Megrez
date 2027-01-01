import { parseWorkEvent, workEventKey, type WorkEvent } from "./protocol.js";

export interface WorkTarget {
  hostId: string;
  id: string;
  uuid: string;
  name: string;
  private: boolean;
}

export interface WorkRelayOptions {
  hostId: string;
  cpUrl: string | null;
  cpToken: string | null;
  isStopped: () => boolean;
  receiveEvent: (event: WorkEvent) => Promise<void>;
  pendingEvents: () => WorkEvent[];
  confirmEvent: (event: WorkEvent) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

class WorkRelayHttpError extends Error {}

export class WorkRelay {
  private running: Promise<void> | null = null;
  private pendingTrigger = false;
  private stopped = false;
  private readonly stopController = new AbortController();

  constructor(private readonly opts: WorkRelayOptions) {}

  schedule(): void {
    if (this.stopped || this.opts.isStopped()) return;
    if (this.running) {
      this.pendingTrigger = true;
      return;
    }
    this.pendingTrigger = false;
    this.running = this.runOnce()
      .catch(() => undefined)
      .finally(() => {
        this.running = null;
        if (this.pendingTrigger && !this.stopped && !this.opts.isStopped()) {
          this.pendingTrigger = false;
          this.schedule();
        }
      });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopController.abort();
    const active = this.running;
    if (active) await active.catch(() => undefined);
  }

  async resolveWorkTarget(ref: string): Promise<WorkTarget> {
    const trimmed = String(ref ?? "").trim();
    const at = trimmed.indexOf("@");
    if (at <= 0 || at !== trimmed.lastIndexOf("@") || at === trimmed.length - 1) {
      throw new Error("Work target must be an explicit bot@host address");
    }
    const botId = trimmed.slice(0, at).trim();
    const hostId = trimmed.slice(at + 1).trim();
    if (!botId || !hostId) throw new Error("Work target must be an explicit bot@host address");
    const snap = await this.requestJson("GET", "/v1/fleet", undefined, 4_000);
    if (!isRecord(snap) || !Array.isArray(snap.hosts)) {
      throw new Error("Control Plane work directory returned malformed response");
    }
    const wantedBot = botId.toLowerCase();
    const wantedHost = hostId.toLowerCase();
    const matches: Array<{ hostId: string; hostRaw: string; bot: Record<string, unknown> }> = [];
    for (const host of snap.hosts) {
      if (!isRecord(host)) continue;
      const hostRaw = typeof host.hostId === "string" ? host.hostId.trim() : "";
      if (!hostRaw || hostRaw.toLowerCase() !== wantedHost) continue;
      const bots = Array.isArray(host.bots) ? host.bots : [];
      for (const bot of bots) {
        if (!isRecord(bot)) continue;
        const rawId = typeof bot.id === "string" ? bot.id.trim() : "";
        if (!rawId || rawId.toLowerCase() !== wantedBot) continue;
        matches.push({ hostId: hostRaw.toLowerCase(), hostRaw, bot });
      }
    }
    if (matches.length === 0) throw new Error("Work target '" + trimmed + "' not found in Control Plane directory");
    if (matches.length > 1) throw new Error("Work target '" + trimmed + "' is ambiguous in Control Plane directory");
    const match = matches[0]!;
    const bot = match.bot;
    const rawId = typeof bot.id === "string" ? bot.id.trim() : "";
    const rawHostId = typeof bot.hostId === "string" ? bot.hostId.trim() : "";
    const rawAddress = typeof bot.address === "string" ? bot.address.trim() : "";
    const uuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    const expectedAddress = rawId + "@" + match.hostRaw;
    if (!rawHostId || rawHostId.toLowerCase() !== match.hostId) {
      throw new Error("Work target '" + trimmed + "' has a missing or conflicting hostId");
    }
    if (!rawAddress || rawAddress.toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new Error("Work target '" + trimmed + "' has a missing or conflicting address");
    }
    if (bot.private === true) throw new Error("Work target '" + trimmed + "' is private");
    if (bot.private !== false) throw new Error("Work target '" + trimmed + "' has a missing or invalid private flag");
    if (!uuid) throw new Error("Work target '" + trimmed + "' has no UUID in Control Plane directory");
    const name = typeof bot.name === "string" && bot.name.trim() ? bot.name.trim() : rawId;
    return {
      hostId: match.hostId,
      id: rawId,
      uuid,
      name,
      private: false,
    };
  }

  async publishWorkReply(input: {
    roomId: string;
    callerBotId: string;
    callerUuid: string;
    workId: string;
    attemptId: string;
    phase: "question" | "result";
    text: string;
  }): Promise<number> {
    if (this.stopped || this.stopController.signal.aborted || this.opts.isStopped()) {
      throw new Error("Work relay stopped");
    }
    this.requireMachineCp();
    const body = {
      roomId: input.roomId,
      callerBotId: input.callerBotId,
      callerUuid: input.callerUuid,
      workId: input.workId,
      attemptId: input.attemptId,
      phase: input.phase,
      text: input.text,
    };
    let data: unknown;
    try {
      data = await this.requestJson("POST", "/v1/work-replies", body, 10_000);
    } catch (err) {
      if (
        err instanceof WorkRelayHttpError ||
        this.stopped ||
        this.stopController.signal.aborted ||
        this.opts.isStopped()
      ) {
        throw err;
      }
      data = await this.requestJson("POST", "/v1/work-replies", body, 10_000);
    }
    if (!isRecord(data) || data.ok !== true || typeof data.seq !== "number" || !Number.isSafeInteger(data.seq) || data.seq < 0) {
      throw new Error("Control Plane work reply returned malformed response");
    }
    return data.seq;
  }

  private requireMachineCp(): { url: string; token: string } {
    const url = this.opts.cpUrl ? this.opts.cpUrl.trim().replace(/\/+$/, "") : "";
    const token = this.opts.cpToken ? this.opts.cpToken.trim() : "";
    if (!url || !token) throw new Error("Control Plane not configured for work relay");
    if (!token.startsWith("sk_machine_")) throw new Error("Work relay requires a machine bearer credential");
    return { url, token };
  }

  private async requestJson(method: string, pathname: string, body: unknown, timeoutMs: number): Promise<unknown> {
    if (this.stopped || this.stopController.signal.aborted || this.opts.isStopped()) {
      throw new Error("Work relay stopped");
    }
    const { url, token } = this.requireMachineCp();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onStop = () => controller.abort();
    this.stopController.signal.addEventListener("abort", onStop, { once: true });
    try {
      const headers: Record<string, string> = { authorization: "Bearer " + token };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await fetch(url + pathname, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new WorkRelayHttpError("Control Plane work " + pathname + " returned invalid JSON");
        }
      }
      if (!res.ok) {
        const reason = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : "HTTP " + res.status;
        throw new WorkRelayHttpError("Control Plane work " + pathname + " failed: " + reason);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
      this.stopController.signal.removeEventListener("abort", onStop);
    }
  }

  private async pullEvents(): Promise<unknown[]> {
    const data = await this.requestJson("GET", "/v1/work/pull", undefined, 10_000);
    if (!isRecord(data) || data.ok !== true || !Array.isArray(data.events)) {
      throw new Error("Control Plane work pull returned malformed response");
    }
    return data.events;
  }

  private async sendEvent(event: WorkEvent): Promise<boolean> {
    const data = await this.requestJson("POST", "/v1/work/send", event, 10_000);
    if (!isRecord(data) || data.ok !== true || typeof data.received !== "boolean") {
      throw new Error("Control Plane work send returned malformed response");
    }
    return data.received;
  }

  private async ackEvent(event: WorkEvent): Promise<void> {
    const data = await this.requestJson("POST", "/v1/work/ack", { key: workEventKey(event) }, 10_000);
    if (!isRecord(data) || data.ok !== true) {
      throw new Error("Control Plane work ack returned malformed response");
    }
  }

  private acceptsDirection(event: WorkEvent): boolean {
    const localHost = this.opts.hostId.trim().toLowerCase();
    const callerHost = event.callerHost.trim().toLowerCase();
    const calleeHost = event.calleeHost.trim().toLowerCase();
    if (event.kind === "submit" || event.kind === "cancel") return calleeHost === localHost;
    return callerHost === localHost;
  }

  private async runOnce(): Promise<void> {
    if (this.stopped || this.opts.isStopped()) return;
    await this.pullOnce();
    if (this.stopped || this.opts.isStopped()) return;
    await this.pushOnce();
  }

  private async pullOnce(): Promise<void> {
    let rawEvents: unknown[];
    try {
      rawEvents = await this.pullEvents();
    } catch {
      return;
    }
    for (const raw of rawEvents) {
      if (this.stopped || this.opts.isStopped()) return;
      let event: WorkEvent;
      try {
        event = parseWorkEvent(raw);
      } catch {
        continue;
      }
      if (!this.acceptsDirection(event)) continue;
      try {
        await this.opts.receiveEvent(event);
      } catch {
        continue;
      }
      if (this.stopped || this.opts.isStopped()) return;
      try {
        await this.ackEvent(event);
      } catch {
        continue;
      }
    }
  }

  private async pushOnce(): Promise<void> {
    let pending: WorkEvent[];
    try {
      pending = this.opts.pendingEvents();
    } catch {
      return;
    }
    for (const event of pending) {
      if (this.stopped || this.opts.isStopped()) return;
      let received: boolean;
      try {
        received = await this.sendEvent(event);
      } catch {
        continue;
      }
      if (!received) continue;
      if (this.stopped || this.opts.isStopped()) return;
      try {
        this.opts.confirmEvent(event);
      } catch {
        continue;
      }
    }
  }
}
