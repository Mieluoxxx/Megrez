import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { Context } from "cordis";

import { expandHomePath } from "./config.js";
import { parseBotAddress } from "./federation.js";
import { Logger, Service } from "./runtime.js";

const execFileAsync = promisify(execFile);
const logger = new Logger("megrez:hc-bridge");

export interface HcTerminalStatus {
  state?: string;
  app?: string;
  title?: string;
  msg?: string;
  kind?: string | null;
  progress?: number | null;
}

export interface HcTerminalSnapshot {
  address: string;
  name?: string | null;
  state: string;
  cwd?: string;
  parent?: string | null;
  keep?: boolean;
  turn?: number;
  reported?: boolean;
  reason?: string | null;
  exit_code?: number | null;
  signal?: string | null;
  title?: string;
  labels?: Record<string, string>;
  status?: HcTerminalStatus | string | null;
}

export interface HcEventBridgeConfig {
  hostId?: string;
  /** Disable spawning `hc events` (for unit tests). */
  autoConnect?: boolean;
  /** Optional override for reading terminal tail output (for unit tests). */
  readTail?: (address: string) => Promise<string | null>;
}

export type HcBridgeEventKind = "done" | "blocked" | "error" | "finished" | "lost";

export interface HcNotificationEvent {
  kind: HcBridgeEventKind;
  address: string;
  canonicalTerminal: string;
  ownerBot: string;
  workId: string | null;
  name: string | null;
  cwd: string | null;
  turn: number;
  statusState: string | null;
  statusMsg: string | null;
  statusTitle: string | null;
  statusKind: string | null;
  exitCode: number | null;
  reason: string | null;
  keep: boolean;
  idempotencyKey: string;
}

export interface HcEventTransitionResult {
  notify: HcNotificationEvent | null;
  settleWork: { workId: string; status: "completed" | "failed"; summary: string } | null;
}

function buildHcEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
  };
}

export function statusWordOf(status: HcTerminalSnapshot["status"]): string {
  if (!status) return "";
  if (typeof status === "string") return status.trim().toLowerCase();
  return typeof status.state === "string" ? status.state.trim().toLowerCase() : "";
}

export function statusMsgOf(status: HcTerminalSnapshot["status"]): string {
  if (!status || typeof status === "string") return "";
  return typeof status.msg === "string" ? status.msg.trim() : "";
}

export function statusTitleOf(status: HcTerminalSnapshot["status"]): string {
  if (!status || typeof status === "string") return "";
  return typeof status.title === "string" ? status.title.trim() : "";
}

export function statusKindOf(status: HcTerminalSnapshot["status"]): string | null {
  if (!status || typeof status === "string") return null;
  return typeof status.kind === "string" && status.kind.trim() ? status.kind.trim() : null;
}

/**
 * Produces a cluster-wide canonical key (`<host>/<localAddr>`) so local and
 * remote daemons observing the same terminal compute identical idempotency keys.
 */
export function computeCanonicalTerminalKey(address: string, localHostId: string): string {
  const clean = String(address || "").trim();
  if (!clean) return "";
  if (clean.includes("/")) return clean;
  return `${localHostId}/${clean}`;
}

export function buildHcIdempotencyKey(opts: {
  canonicalTerminal: string;
  kind: HcBridgeEventKind;
  turn: number;
  statusState: string | null;
  exitCode: number | null;
  reason: string | null;
}): string {
  const tail =
    opts.kind === "finished"
      ? `${opts.exitCode ?? "null"}:${opts.reason ?? "exited"}`
      : opts.kind === "lost"
        ? `lost:${opts.turn}`
        : `${opts.statusState ?? opts.kind}:t${opts.turn}`;
  return `hc-evt:${opts.canonicalTerminal}:${opts.kind}:${tail}`;
}

export function evaluateHcEventTransition(opts: {
  eventType: string;
  prev: HcTerminalSnapshot | undefined;
  next: HcTerminalSnapshot;
  localHostId: string;
}): HcEventTransitionResult {
  const { eventType, prev, next, localHostId } = opts;
  const labels = next.labels ?? {};
  const ownerBot = String(labels.owner_bot || "").trim();
  if (!ownerBot || labels.megrez_notify === "off") {
    return { notify: null, settleWork: null };
  }

  const canonicalTerminal = computeCanonicalTerminalKey(next.address, localHostId);
  const workId = String(labels.work_id || "").trim() || null;
  const name = typeof next.name === "string" && next.name.trim() ? next.name.trim() : null;
  const cwd = typeof next.cwd === "string" && next.cwd.trim() ? next.cwd.trim() : null;
  const turn = typeof next.turn === "number" && Number.isFinite(next.turn) ? next.turn : 0;

  if (eventType === "status") {
    if (prev?.state === "finished" || next.state === "finished") {
      return { notify: null, settleWork: null };
    }
    const prevState = statusWordOf(prev?.status);
    const nextState = statusWordOf(next.status);
    if (nextState !== "done" && nextState !== "blocked" && nextState !== "error") {
      return { notify: null, settleWork: null };
    }
    const prevMsg = statusMsgOf(prev?.status);
    const nextMsg = statusMsgOf(next.status);
    const prevTurn = typeof prev?.turn === "number" ? prev.turn : 0;

    const changed =
      prevState !== nextState ||
      (nextState === "done" && (turn > prevTurn || (Boolean(nextMsg) && nextMsg !== prevMsg))) ||
      ((nextState === "blocked" || nextState === "error") && Boolean(nextMsg) && nextMsg !== prevMsg);
    if (!changed) {
      return { notify: null, settleWork: null };
    }

    const kind: HcBridgeEventKind = nextState;
    const summary = nextMsg || statusTitleOf(next.status) || `Terminal ${name || next.address} reported ${nextState}`;
    const settleWork =
      workId && (nextState === "done" || nextState === "error")
        ? {
            workId,
            status: (nextState === "done" ? "completed" : "failed") as "completed" | "failed",
            summary,
          }
        : null;

    return {
      notify: {
        kind,
        address: next.address,
        canonicalTerminal,
        ownerBot,
        workId,
        name,
        cwd,
        turn,
        statusState: nextState,
        statusMsg: nextMsg || null,
        statusTitle: statusTitleOf(next.status) || null,
        statusKind: statusKindOf(next.status),
        exitCode: null,
        reason: null,
        keep: Boolean(next.keep),
        idempotencyKey: buildHcIdempotencyKey({
          canonicalTerminal,
          kind,
          turn,
          statusState: nextState,
          exitCode: null,
          reason: null,
        }),
      },
      settleWork,
    };
  }

  if (eventType === "finished") {
    if (!prev || prev.state !== "live") {
      return { notify: null, settleWork: null };
    }
    const exitCode = typeof next.exit_code === "number" ? next.exit_code : null;
    const reason = typeof next.reason === "string" && next.reason.trim() ? next.reason.trim() : "exited";
    const ok = exitCode === 0 && reason === "exited";
    const summary = ok
      ? `Terminal ${name || next.address} exited cleanly (code 0).`
      : `Terminal ${name || next.address} finished (reason=${reason}, exit_code=${exitCode ?? "null"}).`;
    const settleWork = workId
      ? { workId, status: (ok ? "completed" : "failed") as "completed" | "failed", summary }
      : null;

    // Avoid waking the bot twice when a coding agent already reported `done` and then exited cleanly.
    if (ok && statusWordOf(prev.status) === "done" && prev.reported) {
      return { notify: null, settleWork };
    }

    return {
      notify: {
        kind: "finished",
        address: next.address,
        canonicalTerminal,
        ownerBot,
        workId,
        name,
        cwd,
        turn,
        statusState: "finished",
        statusMsg: statusMsgOf(next.status) || null,
        statusTitle: statusTitleOf(next.status) || null,
        statusKind: null,
        exitCode,
        reason,
        keep: Boolean(next.keep),
        idempotencyKey: buildHcIdempotencyKey({
          canonicalTerminal,
          kind: "finished",
          turn,
          statusState: "finished",
          exitCode,
          reason,
        }),
      },
      settleWork,
    };
  }

  if (eventType === "lost") {
    if (!prev || prev.state !== "live") {
      return { notify: null, settleWork: null };
    }
    return {
      notify: {
        kind: "lost",
        address: next.address,
        canonicalTerminal,
        ownerBot,
        workId,
        name,
        cwd,
        turn,
        statusState: "lost",
        statusMsg: null,
        statusTitle: null,
        statusKind: null,
        exitCode: null,
        reason: "lost",
        keep: Boolean(next.keep),
        idempotencyKey: buildHcIdempotencyKey({
          canonicalTerminal,
          kind: "lost",
          turn,
          statusState: "lost",
          exitCode: null,
          reason: "lost",
        }),
      },
      settleWork: null,
    };
  }

  return { notify: null, settleWork: null };
}

const PURE_BOX_CHROME_RE = /^[┌┐└┘├┤┬┴┼─━═│┃╭╮╰╯~_\-\s]+$/;
const TUI_FOOTER_CHROME_RE = /^(?:[┌└│]\s*(?:●\s*就绪|输入消息)|Ctrl\+[A-Z]\s)/;

/**
 * Strips full-screen TUI blank padding rows, trailing spaces, and decorative frame chrome
 * so `<terminal_tail>` stays compact and high-signal (at most 8 lines / 500 chars).
 */
export function sanitizeTerminalTail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const meaningful: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmedRight = rawLine.replace(/[ \t]+$/g, "");
    const trimmed = trimmedRight.trim();
    if (!trimmed) continue;
    if (PURE_BOX_CHROME_RE.test(trimmed)) continue;
    if (TUI_FOOTER_CHROME_RE.test(trimmed)) continue;
    meaningful.push(trimmedRight);
  }
  if (meaningful.length === 0) return null;
  const tail = meaningful.slice(-8).join("\n");
  return tail.length > 500 ? `...\n${tail.slice(-500)}` : tail;
}

export function formatHcEventNotification(
  ev: HcNotificationEvent,
  tailOutput?: string | null,
): string {
  const label = ev.name ? `${ev.name} (${ev.address})` : ev.address;
  const headerParts = [`[hc child event] terminal=${label}`, `event=${ev.kind}`];
  if (ev.workId) headerParts.push(`work=${ev.workId}`);
  if (ev.kind === "finished") {
    headerParts.push(`reason=${ev.reason ?? "exited"}`, `exit_code=${ev.exitCode ?? "null"}`);
  }
  if (ev.statusKind) headerParts.push(`kind=${ev.statusKind}`);

  const lines: string[] = [headerParts.join(" · ")];
  if (ev.cwd) lines.push(`cwd: ${ev.cwd}`);
  if (ev.statusTitle) lines.push(`title: ${ev.statusTitle}`);
  if (ev.statusMsg) lines.push(`message: ${ev.statusMsg}`);
  if (ev.kind === "lost") {
    lines.push(
      ev.keep
        ? "note: terminal connection lost (`keep=true`; herdr-core will attempt recovery)."
        : "note: terminal connection lost.",
    );
  }
  const cleanTail = sanitizeTerminalTail(tailOutput);
  if (cleanTail) {
    lines.push(`<terminal_tail>\n${cleanTail}\n</terminal_tail>`);
  }
  lines.push(
    `Next: inspect further with \`hc read --lines 80 ${ev.address}\`, follow up with \`hc send ${ev.address} "..."\`, or summarize the outcome concisely for the owner.`,
  );
  return lines.join("\n");
}

export interface HcSpawnArgsInput {
  ownerBot: string;
  command: string | string[];
  workId?: string | null;
  name?: string;
  cwd?: string;
  on?: string;
  keep?: boolean;
  rm?: boolean;
  notify?: boolean;
}

export function buildHcSpawnArgs(input: HcSpawnArgsInput): string[] {
  const args: string[] = [
    "run",
    "--bg",
    "--no-parent",
    "--json",
    "--label",
    `owner_bot=${input.ownerBot}`,
  ];
  if (input.workId) {
    args.push("--label", `work_id=${input.workId}`);
  }
  if (input.notify === false) {
    args.push("--label", "megrez_notify=off");
  }
  if (input.name?.trim()) {
    args.push("--name", input.name.trim());
  }
  if (input.cwd?.trim()) {
    args.push("--cwd", input.cwd.trim());
  }
  if (input.on?.trim()) {
    args.push("--on", input.on.trim());
  }
  if (input.keep) {
    args.push("--keep");
  }
  if (input.rm) {
    args.push("--rm");
  }
  args.push("--");
  if (Array.isArray(input.command)) {
    const cleaned = input.command.map((s) => String(s)).filter((s) => s.length > 0);
    if (cleaned.length === 0) {
      throw new Error("hc_spawn requires a non-empty command array");
    }
    args.push(...cleaned);
  } else {
    const cmd = String(input.command || "").trim();
    if (!cmd) {
      throw new Error("hc_spawn requires a non-empty command");
    }
    args.push(cmd);
  }
  return args;
}

/**
 * Native event-driven bridge between `herdr-core` (`hc events --json`) and Megrez Bot Inboxes.
 * Replaces fragile fake-PTY inbox terminals with structured, idempotent push delivery and
 * first-class `hc_spawn` / `hc_list` Bot tools.
 */
export class HcEventBridgeService extends Service {
  static inject = {
    required: ["inbox", "team"],
    optional: ["federation"],
  };

  readonly hostId: string;
  private readonly autoConnect: boolean;
  private readonly readTailOverride?: (address: string) => Promise<string | null>;
  private proc: ChildProcess | null = null;
  private buf = "";
  private seq = 0;
  private stopping = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 1_000;
  private readonly terminals = new Map<string, HcTerminalSnapshot>();

  constructor(ctx: Context, config: HcEventBridgeConfig = {}) {
    super(ctx, "hcBridge", false);
    this.hostId = (
      config.hostId ??
      process.env.MEGREZ_HOST_ID ??
      os.hostname().split(".")[0] ??
      "local"
    )
      .trim()
      .toLowerCase();
    this.autoConnect = config.autoConnect !== false;
    this.readTailOverride = config.readTail;
  }

  protected async start(): Promise<void> {
    this.stopping = false;
    await this.registerTools().catch((err) => {
      logger.warn(`Failed to register hc tools: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (this.autoConnect) {
      this.connectEventStream();
    }
  }

  protected stop(): void {
    this.stopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const child = this.proc;
    this.proc = null;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  getTrackedTerminals(): HcTerminalSnapshot[] {
    return Array.from(this.terminals.values());
  }

  private connectEventStream(): void {
    if (this.stopping || this.proc) return;
    let child: ChildProcess;
    try {
      child = spawn("hc", ["events", "--json"], {
        stdio: ["ignore", "pipe", "pipe"],
        env: buildHcEnv(),
      });
    } catch (err) {
      logger.warn(`Unable to spawn hc events: ${err instanceof Error ? err.message : String(err)}`);
      this.scheduleReconnect();
      return;
    }

    this.proc = child;
    this.buf = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        this.handleStreamLine(line);
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) logger.debug(`hc events stderr: ${msg}`);
    });

    child.on("error", (err) => {
      if (this.proc === child) this.proc = null;
      logger.debug(`hc events process error: ${err.message}`);
      this.scheduleReconnect();
    });

    child.on("exit", (code, signal) => {
      if (this.proc === child) this.proc = null;
      if (!this.stopping) {
        logger.debug(`hc events exited (code=${code ?? "null"}, signal=${signal ?? "null"}); reconnecting`);
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(15_000, Math.round(this.reconnectDelayMs * 1.8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectEventStream();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  /** Exposed for deterministic unit testing of the NDJSON event stream state machine. */
  handleStreamLine(line: string): HcEventTransitionResult | null {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return null;
    }

    // Initial snapshot line: { channel, seq, terminals: [...] }
    if (Array.isArray(parsed.terminals)) {
      this.loadSnapshot(
        parsed.terminals as HcTerminalSnapshot[],
        typeof parsed.seq === "number" ? parsed.seq : 0,
      );
      this.reconnectDelayMs = 1_000;
      logger.info(`HcEventBridge connected (${this.terminals.size} terminal(s) in snapshot)`);
      return null;
    }

    const method = typeof parsed.method === "string" ? parsed.method : "";
    const params =
      parsed.params && typeof parsed.params === "object"
        ? (parsed.params as Record<string, unknown>)
        : null;
    if (!params) return null;

    if (method === "missed") {
      if (Array.isArray(params.terminals)) {
        this.loadSnapshot(
          params.terminals as HcTerminalSnapshot[],
          typeof params.seq === "number" ? params.seq : this.seq,
        );
      }
      return null;
    }

    if (method !== "event") return null;

    const seq = typeof params.seq === "number" ? params.seq : 0;
    if (seq > 0 && seq <= this.seq) return null;
    if (seq > this.seq) this.seq = seq;

    const eventType = typeof params.type === "string" ? params.type : "";
    const address = typeof params.terminal === "string" ? params.terminal : "";
    const data =
      params.data && typeof params.data === "object"
        ? (params.data as Record<string, unknown>)
        : {};
    if (!address || !eventType || eventType === "doc") return null;

    const prev = this.terminals.get(address);
    const next = this.applyEvent(eventType, address, data, prev);
    if (!next) return null;

    const transition = evaluateHcEventTransition({
      eventType,
      prev,
      next,
      localHostId: this.hostId,
    });

    if (transition.settleWork) {
      this.settleLinkedWork(transition.settleWork);
    }
    if (transition.notify) {
      void this.dispatchNotification(transition.notify).catch((err) => {
        logger.debug(
          `Failed to dispatch hc event notification: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
    return transition;
  }

  private loadSnapshot(list: HcTerminalSnapshot[], seq: number): void {
    this.terminals.clear();
    for (const item of list) {
      if (item && typeof item.address === "string" && item.address) {
        this.terminals.set(item.address, item);
      }
    }
    if (seq > this.seq) this.seq = seq;
  }

  private applyEvent(
    eventType: string,
    address: string,
    data: Record<string, unknown>,
    prev: HcTerminalSnapshot | undefined,
  ): HcTerminalSnapshot | null {
    if (eventType === "removed") {
      this.terminals.delete(address);
      return null;
    }
    if (eventType === "created" || eventType === "restarted") {
      const record = { ...(data as unknown as HcTerminalSnapshot), address };
      this.terminals.set(address, record);
      return record;
    }
    if (eventType === "labels") {
      if (data.record && typeof data.record === "object") {
        const record = { ...(data.record as HcTerminalSnapshot), address };
        this.terminals.set(address, record);
        return record;
      }
      if (!prev) return null;
      const updated: HcTerminalSnapshot = {
        ...prev,
        labels:
          data.labels && typeof data.labels === "object"
            ? (data.labels as Record<string, string>)
            : prev.labels,
      };
      this.terminals.set(address, updated);
      return updated;
    }

    if (!prev) return null;

    if (eventType === "status") {
      const updated: HcTerminalSnapshot = {
        ...prev,
        status: (data.status as HcTerminalSnapshot["status"]) ?? null,
        reported:
          typeof data.reported === "boolean" ? data.reported : prev.reported,
      };
      this.terminals.set(address, updated);
      return updated;
    }
    if (eventType === "finished" || eventType === "lost") {
      const updated: HcTerminalSnapshot = {
        ...prev,
        state: eventType === "lost" ? "live" : "finished",
        reason: typeof data.reason === "string" ? data.reason : prev.reason ?? null,
        exit_code:
          typeof data.exit_code === "number" || data.exit_code === null
            ? (data.exit_code as number | null)
            : prev.exit_code ?? null,
        signal:
          typeof data.signal === "string" || data.signal === null
            ? (data.signal as string | null)
            : prev.signal ?? null,
      };
      this.terminals.set(address, updated);
      return updated;
    }
    if (eventType === "turn") {
      const updated: HcTerminalSnapshot = {
        ...prev,
        turn: typeof data.turn === "number" ? data.turn : prev.turn,
      };
      this.terminals.set(address, updated);
      return updated;
    }
    if (eventType === "title") {
      const updated: HcTerminalSnapshot = {
        ...prev,
        title: typeof data.title === "string" ? data.title : prev.title,
      };
      this.terminals.set(address, updated);
      return updated;
    }
    if (eventType === "keep") {
      const updated: HcTerminalSnapshot = {
        ...prev,
        keep: typeof data.keep === "boolean" ? data.keep : prev.keep,
      };
      this.terminals.set(address, updated);
      return updated;
    }
    return prev;
  }

  private settleLinkedWork(work: {
    workId: string;
    status: "completed" | "failed";
    summary: string;
  }): void {
    const coord = this.ctx.team?.coordination;
    if (!coord) return;
    try {
      const existing = coord.getWork(work.workId);
      if (!existing || (existing.status !== "open" && existing.status !== "waiting_ask")) {
        return;
      }
      coord.settleWork(work.workId, work.status, work.summary);
    } catch (err) {
      logger.debug(
        `Failed to settle work ${work.workId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async readTerminalTail(address: string): Promise<string | null> {
    if (this.readTailOverride) {
      return this.readTailOverride(address).catch(() => null);
    }
    try {
      const { stdout } = await execFileAsync(
        "hc",
        ["read", "--lines", "30", address],
        { timeout: 2_500, maxBuffer: 512 * 1024, env: buildHcEnv() },
      );
      const trimmed = stdout.trim();
      return trimmed || null;
    } catch {
      return null;
    }
  }

  async dispatchNotification(ev: HcNotificationEvent): Promise<{ delivered: boolean; deduplicated?: boolean }> {
    const target = parseBotAddress(ev.ownerBot, this.hostId);
    const isRemoteTerminal = ev.address.includes("/");

    // Only forward cross-host when this daemon owns the local terminal; prevents N-way amplification.
    if (target.hostId !== this.hostId && isRemoteTerminal) {
      return { delivered: false };
    }

    const needsTail =
      (ev.kind === "finished" && ev.reason !== "killed") ||
      ev.kind === "blocked" ||
      ev.kind === "error" ||
      !ev.statusMsg;
    const tail = needsTail ? await this.readTerminalTail(ev.address) : null;
    const input = formatHcEventNotification(ev, tail);

    if (target.hostId === this.hostId) {
      const bot = this.ctx.team?.findBotByRef(target.botId);
      if (!bot) {
        logger.debug(`Ignoring hc event for unknown local bot "${target.botId}" (${ev.address})`);
        return { delivered: false };
      }
      const res = this.ctx.inbox.enqueue({
        idempotencyKey: ev.idempotencyKey,
        sessionKey: `dm:${bot.id}`,
        origin: "system",
        botId: bot.id,
        payload: {
          input,
          platform: "hc",
          channelId: `dm:${bot.id}`,
          userId: "hc-events",
          userName: `hc:${ev.name || ev.address}`,
          isOwner: true,
          terminal: ev.address,
          workId: ev.workId,
          eventKind: ev.kind,
        },
      });
      if (!res.deduplicated) {
        logger.info(
          `Enqueued hc ${ev.kind} event for ${bot.id}@${this.hostId} from ${ev.address}${ev.workId ? ` (${ev.workId})` : ""}`,
        );
      }
      return { delivered: true, deduplicated: res.deduplicated };
    }

    const federation = this.ctx.federation;
    if (!federation) return { delivered: false };
    const delivered = await federation.deliverHcEventToHost({
      targetHostId: target.hostId,
      targetBotId: target.botId,
      idempotencyKey: ev.idempotencyKey,
      from: `hc:${this.hostId}/${ev.name || ev.address}`,
      terminal: ev.canonicalTerminal,
      workId: ev.workId,
      eventKind: ev.kind,
      input,
    });
    return { delivered };
  }

  private async registerTools(): Promise<void> {
    const tools = this.ctx.agentTools;

    await tools.registerTool<{
      command: string | string[];
      name?: string;
      cwd?: string;
      on?: string;
      goal?: string;
      keep?: boolean;
      rm?: boolean;
      notify?: boolean;
    }>(
      {
        name: "hc_spawn",
        capability: "host",
        description:
          "Spawn a background Herdr (`hc`) child terminal automatically tagged with your `owner_bot` and tracked `work_id`. Completion, blocked, error, and exit events are streamed automatically to your Inbox by Megrez Daemon (no polling or fake inbox terminal needed).",
        exposure: "direct",
        defaultActive: false,
        promptSnippet:
          "Spawn an `hc` child worker terminal with automatic `owner_bot` tracking and async Inbox notifications.",
        parameters: {
          type: "object",
          properties: {
            command: {
              oneOf: [
                { type: "string" },
                { type: "array", items: { type: "string" } },
              ],
              description:
                "Command/program and arguments (or template name), e.g. `[\"agy\", \"--prompt\", \"...\"]` or `\"npm test\"`.",
            },
            name: {
              type: "string",
              description: "Unique terminal name (1-32 chars of a-z 0-9 - _).",
            },
            cwd: {
              type: "string",
              description: "Working directory (defaults to your bot cwd on local host).",
            },
            on: {
              type: "string",
              description: "Optional remote Herdr machine name (e.g. `worker-1`, `worker-2`, `host-b`).",
            },
            goal: {
              type: "string",
              description: "Concise task summary recorded in `megrez works`.",
            },
            keep: {
              type: "boolean",
              description: "Recover terminal in place across disconnects (`hc run --keep`).",
            },
            rm: {
              type: "boolean",
              description: "Auto-remove terminal right after exit (only for ephemeral one-off checks).",
            },
            notify: {
              type: "boolean",
              description: "Set false to suppress automatic Inbox notifications for this terminal (default: true).",
            },
          },
          required: ["command"],
        },
        execute: async (args, tctx) => {
          const callerBotId =
            tctx.botId?.trim() || this.ctx.team?.getDefaultBot()?.id || "chief";
          const callerBot = this.ctx.team?.findBotByRef(callerBotId);
          const ownerBot = `${callerBot?.id ?? callerBotId}@${this.hostId}`;
          const rawCwd = args.cwd?.trim() || (!args.on ? callerBot?.cwd : undefined);
          const cwd = rawCwd && !args.on ? path.resolve(expandHomePath(rawCwd)) : rawCwd;
          if (!args.on && cwd && !existsSync(cwd)) {
            return `Error spawning hc child terminal: local cwd does not exist (${cwd}). Pick an existing directory instead.`;
          }

          const cmdPreview = Array.isArray(args.command)
            ? args.command.join(" ")
            : String(args.command || "");
          let workId: string | null = null;
          if (this.ctx.team?.coordination) {
            const work = this.ctx.team.coordination.createWork({
              callerBotId: callerBot?.id ?? callerBotId,
              calleeBotId: `hc:${args.name?.trim() || (args.on ? `${args.on}:worker` : "worker")}`,
              callerLifelineKey: `dm:${callerBot?.id ?? callerBotId}`,
              goal: (args.goal?.trim() || cmdPreview).slice(0, 500),
              deliverTo: "me",
            });
            workId = work.id;
          }

          const argv = buildHcSpawnArgs({
            ownerBot,
            workId,
            command: args.command,
            name: args.name,
            cwd,
            on: args.on,
            keep: args.keep,
            rm: args.rm,
            notify: args.notify,
          });

          try {
            const { stdout } = await execFileAsync("hc", argv, {
              timeout: 15_000,
              maxBuffer: 2 * 1024 * 1024,
              env: buildHcEnv(),
            });
            let parsed: Record<string, unknown> = {};
            try {
              parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
            } catch {
              // ignore non-JSON fallback
            }
            const addr = String(parsed.address || "").trim();
            return JSON.stringify(
              {
                ok: true,
                address: addr || null,
                name: parsed.name ?? args.name ?? null,
                owner_bot: ownerBot,
                work_id: workId,
                notify: args.notify !== false,
                note:
                  args.notify === false
                    ? "Spawned with automatic Inbox notifications disabled."
                    : "Megrez Daemon will automatically push done/blocked/error/finished events to your Inbox.",
              },
              null,
              2,
            );
          } catch (err) {
            if (workId && this.ctx.team?.coordination) {
              this.ctx.team.coordination.settleWork(
                workId,
                "failed",
                err instanceof Error ? err.message : String(err),
              );
            }
            const msg = err instanceof Error ? err.message : String(err);
            return `Error spawning hc child terminal: ${msg}`;
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{ all?: boolean }>(
      {
        name: "hc_list",
        capability: "host",
        description:
          "List live Herdr (`hc`) child terminals owned by you (`labels.owner_bot`), showing address, name, status, work_id, and cwd.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: true, idempotentHint: true },
        promptSnippet: "List your live `hc` child worker terminals (`labels.owner_bot`).",
        parameters: {
          type: "object",
          properties: {
            all: {
              type: "boolean",
              description: "When true, include terminals owned by other bots too.",
            },
          },
        },
        execute: async (args, tctx) => {
          const callerBotId =
            tctx.botId?.trim() || this.ctx.team?.getDefaultBot()?.id || "chief";
          const ownerCanonical = `${callerBotId}@${this.hostId}`.toLowerCase();
          const live = Array.from(this.terminals.values()).filter((t) => {
            if (t.state !== "live") return false;
            const owner = String(t.labels?.owner_bot || "").trim().toLowerCase();
            if (!owner) return false;
            if (args.all) return true;
            return owner === ownerCanonical || owner === callerBotId.toLowerCase();
          });
          if (live.length === 0) {
            return `No live hc child terminals currently tracked for ${ownerCanonical}.`;
          }
          const lines = [`## Live hc Child Terminals (${ownerCanonical})`];
          for (const t of live) {
            const st = statusWordOf(t.status) || t.state;
            const work = t.labels?.work_id ? ` · work=${t.labels.work_id}` : "";
            const name = t.name ? ` (${t.name})` : "";
            const msg = statusMsgOf(t.status);
            lines.push(
              `- **${t.address}**${name} · status=${st}${work} · cwd=${t.cwd || "-"}${msg ? ` · "${msg.slice(0, 120)}"` : ""}`,
            );
          }
          return lines.join("\n");
        },
      },
      this.ctx,
    );
  }
}
