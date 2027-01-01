import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import type { Context } from "cordis";

import {
  derivePrimaryState,
  type BotAttentionSeverity,
  type BotDetailedStatus,
  type BotExecutionSubstate,
  type BotPrimaryState,
} from "./bot-status.js";
import { expandHomePath, resolveMegrezHome } from "./config.js";
import type {
  ControlPlaneMemoryEntry,
  ControlPlaneMemoryProposal,
  MutateSharedMemoryInput,
} from "./control-plane-memory.js";
import { Logger, Service } from "./runtime.js";
import * as roomStore from "./rooms/federation-store.js";
import { resolveRoomTargets } from "./rooms/routing.js";
import { GroupMemory } from "./group-memory/store.js";
import { RoomTurnLedger } from "./rooms/turn-ledger.js";
import { groupInput } from "./group-memory/input.js";
import { ensureStewardColumn, roomSettings, updateRoom } from "./rooms/settings.js";
import { dispatchFederatedRoom } from "./rooms/federation-delivery.js";
import {
  buildDelegationPrompt,
  buildVerifierPrompt,
  parseVerifierVerdict,
} from "./delegation.js";

const execFileAsync = promisify(execFile);
const logger = new Logger("megrez:federation");

export const MEGREZ_HOST_DOC = "megrez.host";
export const DEFAULT_HERDR_BRIDGE_PORT = 7878;

export interface HostBotSummary {
  id: string;
  uuid?: string;
  address: string; // `${id}@${hostId}`
  hostId: string;
  name: string;
  engine?: "mizar" | "agy";
  role: string;
  profile: string;
  isMain: boolean;
  private: boolean;
  status: BotDetailedStatus | string;
  primaryState?: BotPrimaryState;
  substate?: BotExecutionSubstate | null;
  activeCount?: number;
  queuedCount?: number;
  activeSessions?: string[];
  severity?: BotAttentionSeverity | null;
  statusReason?: string;
  dmDoneAt?: number;
  cwd: string;
  model: string;
  lastActiveAt?: number;
}

export interface HostDocPayload {
  version: 1;
  host_id: string;
  hostname: string;
  port: number;
  ips: string[];
  control_socket: string | null;
  pid: number;
  bots: HostBotSummary[];
  rooms: Array<{ id: string; name: string; members: string[]; steward: string | null; anchorHost: string }>;
  updated_at: number;
}

export interface DiscoveredPeer {
  hostId: string;
  hcName: string;
  state: "connected" | "offline" | "local";
  ips: string[];
  port: number;
  token: string | null;
  controlSocket: string | null;
  bots: HostBotSummary[];
  rooms: Array<{ id: string; name: string; members: string[]; steward: string | null; anchorHost: string }>;
  updatedAt: number;
}

export interface FederatedRoomRecord {
  id: string;
  name: string;
  anchorHost: string;
  steward: string | null;
  members: string[]; // canonical `<botId>@<hostId>`
  createdAt: number;
  updatedAt: number;
}

export interface FederatedRoomMessage {
  id: string;
  roomId: string;
  seq: number;
  sender: string; // "owner" or `<botId>@<hostId>`
  senderName: string;
  senderHost: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: number;
}

export interface FederationServiceConfig {
  /** Logical host ID advertised to the trust ring (default: short hostname or MEGREZ_HOST_ID) */
  hostId?: string;
  /** TCP port advertised by HerdrBridgeService (default: 7878) */
  port?: number;
  /** SQLite path for federated group rooms (default `~/.megrez/federation.sqlite`; `false` for `:memory:`) */
  dbFile?: string | false;
  /** Enable `herdr-core` (`hc`) trust-ring advertisement & discovery (default: true) */
  enableHerdrCore?: boolean;
  /** Override Megrez home directory (used for token & federation DB; defaults to `~/.megrez`) */
  homeDir?: string;
  /** Optional thin cloud control-plane endpoint for instant fleet registry, rooms, and offline mailbox */
  controlPlane?: { url?: string; token?: string; intervalMs?: number };
}

export function resolveApiTokenPath(homeDir?: string): string {
  return path.join(homeDir ? path.resolve(expandHomePath(homeDir)) : resolveMegrezHome(), "api-token");
}

export function ensureMegrezApiToken(homeDir?: string): string {
  const tokenPath = resolveApiTokenPath(homeDir);
  mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // ignore on platforms without chmod
  }
  return token;
}

export function collectPrivateIPv4s(): string[] {
  const ifaces = os.networkInterfaces();
  const preferredPrefix = process.env.MEGREZ_PREFERRED_SUBNET?.trim();
  const preferred: string[] = [];
  const tailscale: string[] = [];
  const lan: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      const ip = addr.address;
      if (preferredPrefix && ip.startsWith(preferredPrefix)) preferred.push(ip);
      else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) tailscale.push(ip);
      else if (
        ip.startsWith("10.") ||
        ip.startsWith("192.168.") ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
      ) {
        lan.push(ip);
      }
    }
  }
  return Array.from(new Set([...preferred, ...lan, ...tailscale]));
}

export function parseBotAddress(
  raw: string,
  defaultHostId: string,
): { botId: string; hostId: string; canonical: string } {
  const clean = String(raw || "").trim().replace(/^@+/, "");
  const fallbackHost = String(defaultHostId || "").trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at > 0 && at < clean.length - 1) {
    const botId = clean.slice(0, at).trim().toLowerCase();
    const hostId = clean.slice(at + 1).trim().toLowerCase();
    return { botId, hostId, canonical: `${botId}@${hostId}` };
  }
  const botId = clean.toLowerCase();
  return {
    botId,
    hostId: fallbackHost,
    canonical: fallbackHost ? `${botId}@${fallbackHost}` : botId,
  };
}

class HcClient {
  private proc: ReturnType<typeof spawn> | null = null;
  private nextId = 1;
  private buf = "";
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  private ensureStarted(): void {
    if (this.proc && !this.proc.killed) return;
    const child = spawn("hc", ["connect"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
      },
    });
    this.proc = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || "hc rpc error"));
          else entry.resolve(msg.result);
        }
      }
    });
    const failAll = (reason: string) => {
      if (this.proc === child) this.proc = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };
    child.on("error", (err) => failAll(err.message));
    child.on("exit", (code) => failAll(`hc connect exited (${code ?? "null"})`));
  }

  async call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8_000,
  ): Promise<T> {
    this.ensureStarted();
    const child = this.proc;
    if (!child?.stdin) throw new Error("hc connect stdin unavailable");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`hc ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    const child = this.proc;
    this.proc = null;
    if (child) {
      try {
        child.stdin?.end();
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

async function callTcpJsonRpc<T = Record<string, unknown>>(opts: {
  host: string;
  port: number;
  token: string;
  method: string;
  params?: Record<string, unknown>;
  botId?: string;
  connectTimeoutMs?: number;
  timeoutMs?: number;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = net.createConnection({ host: opts.host, port: opts.port });
    let buf = "";
    let authed = false;
    let settled = false;
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(connTimer);
      clearTimeout(reqTimer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val as T);
    };
    const connTimer = setTimeout(
      () => finish(new Error(`TCP connect timeout to ${opts.host}:${opts.port}`)),
      opts.connectTimeoutMs ?? 2_500,
    );
    const reqTimer = setTimeout(
      () => finish(new Error(`Peer RPC timeout (${opts.method}) to ${opts.host}:${opts.port}`)),
      opts.timeoutMs ?? 120_000,
    );
    socket.once("error", (err) => finish(err));
    socket.once("close", () => {
      if (!settled) finish(new Error(`Peer socket closed before ${opts.method} reply`));
    });
    socket.once("connect", () => {
      clearTimeout(connTimer);
      const helloParams: Record<string, unknown> = { token: opts.token };
      if (opts.botId) helloParams.bot_id = opts.botId;
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.hello", params: helloParams })}\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !authed) {
          if (msg.error) return finish(new Error(msg.error.message || "Peer auth.hello failed"));
          authed = true;
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: opts.method, params: opts.params ?? {} })}\n`,
          );
        } else if (msg.id === 2) {
          if (msg.error) return finish(new Error(msg.error.message || `${opts.method} failed`));
          return finish(null, msg.result as T);
        }
      }
    });
  });
}

/**
 * Autonomous Peer Federation & Multi-Host Group Room Service (`ctx.federation`).
 *
 * Uses `herdr-core` (`hc`) natively as the SSH-authenticated trust ring for:
 * - Advertising this host's autonomous Bots & endpoints (`megrez.host` doc)
 * - Discovering trusted peer hosts and fetching their API tokens securely via `file.read --on`
 * - Routing cross-host `bot@host` delegations and Federated Group Room turns (direct TCP with `hc exec` fallback)
 */
export class FederationService extends Service<FederationServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["mizar", "team", "health", "control", "megrezMemory", "schedules", "inbox"],
  };

  readonly hostId: string;
  readonly port: number;
  readonly apiToken: string;
  readonly homeDir: string;
  private readonly enableHerdrCore: boolean;
  private readonly db: DatabaseSync;
  readonly groupMemory: GroupMemory;
  private readonly turns: RoomTurnLedger;
  private stopped = false;
  private hc: HcClient | null = null;
  private peersCache: { at: number; peers: DiscoveredPeer[] } | null = null;
  private staticPeers = new Map<string, DiscoveredPeer>();
  private advertiseTimer: NodeJS.Timeout | null = null;
  private cpHeartbeatTimer: NodeJS.Timeout | null = null;
  private cpSyncTimer: NodeJS.Timeout | null = null;
  private cpSyncInFlight = false;
  private cpSyncPending = false;
  private cpSyncPendingUrgent = false;
  private offStatusEvents: (() => void) | null = null;
  private cpUrl: string | null = null;
  private cpToken: string | null = null;
  private cpIntervalMs = 15_000;
  activeButlerAddress = "chief@primary";
  butlerEpoch = 1;
  private lastMemoryRev = -1;
  private memorySyncing = false;
  private bundlesSynced = false;
  private roomListeners = new Set<(event: string, payload: Record<string, unknown>) => void>();

  constructor(ctx: Context, config: FederationServiceConfig = {}) {
    super(ctx, "federation", false);
    this.config = config;
    const rawHost =
      config.hostId?.trim() ||
      process.env.MEGREZ_HOST_ID?.trim() ||
      process.env.HERDR_MACHINE_NAME?.trim() ||
      os.hostname().split(".")[0]?.toLowerCase() ||
      "local";
    this.hostId = rawHost.toLowerCase();
    this.port = Number(config.port ?? process.env.MEGREZ_HERDR_PORT ?? DEFAULT_HERDR_BRIDGE_PORT);
    this.homeDir = config.homeDir ? path.resolve(expandHomePath(config.homeDir)) : resolveMegrezHome();
    this.apiToken = ensureMegrezApiToken(this.homeDir);
    this.enableHerdrCore = config.enableHerdrCore !== false;
    this.resolveControlPlaneConfig(config.controlPlane);

    const dbPath =
      config.dbFile === false
        ? ":memory:"
        : config.dbFile
          ? path.resolve(expandHomePath(config.dbFile))
          : path.join(this.homeDir, "federation.sqlite");
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.groupMemory = new GroupMemory(this.db);
    this.turns = new RoomTurnLedger(this.db);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fed_rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        anchor_host TEXT NOT NULL,
        members_json TEXT NOT NULL,
        steward TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fed_room_messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sender TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        sender_host TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fed_room_msgs_room_seq
        ON fed_room_messages(room_id, seq);
    `);
    ensureStewardColumn(this.db, "fed_rooms");
  }

  onRoomEvent(fn: (event: string, payload: Record<string, unknown>) => void): () => void {
    this.roomListeners.add(fn);
    return () => this.roomListeners.delete(fn);
  }

  private emitRoomEvent(event: string, payload: Record<string, unknown>): void {
    for (const fn of this.roomListeners) {
      try {
        fn(event, payload);
      } catch {
        // ignore listener failure
      }
    }
  }

  private resolveControlPlaneConfig(cfg?: { url?: string; token?: string; intervalMs?: number }): void {
    let url = cfg?.url?.trim() || process.env.MEGREZ_CONTROL_PLANE_URL?.trim() || null;
    let token = cfg?.token?.trim() || process.env.MEGREZ_CLUSTER_TOKEN?.trim() || null;
    let intervalMs = Number(cfg?.intervalMs || 15_000);
    const cpFile = path.join(this.homeDir, "control-plane.json");
    if ((!url || !token) && existsSync(cpFile)) {
      try {
        const parsed = JSON.parse(readFileSync(cpFile, "utf8")) as { url?: string; token?: string; intervalMs?: number };
        if (!url && parsed.url) url = parsed.url.trim();
        if (!token && parsed.token) token = parsed.token.trim();
        if (parsed.intervalMs) intervalMs = Number(parsed.intervalMs);
      } catch {
        // ignore malformed control-plane.json
      }
    }
    if (!token) {
      const tokFile = path.join(this.homeDir, "cluster-token");
      if (existsSync(tokFile)) {
        try {
          token = readFileSync(tokFile, "utf8").trim() || null;
        } catch {
          // ignore
        }
      }
    }
    this.cpUrl = url ? url.replace(/\/+$/, "") : null;
    this.cpToken = token;
    this.cpIntervalMs = Math.max(5_000, intervalMs || 15_000);
  }

  async sendControlPlaneHeartbeat(): Promise<boolean> {
    if (this.stopped || !this.cpUrl || !this.cpToken) return false;
    if (this.cpSyncInFlight) {
      this.cpSyncPending = true;
      return false;
    }
    this.cpSyncInFlight = true;
    const doc = this.buildLocalHostDoc();
    try {
      const res = await fetch(`${this.cpUrl}/v1/hosts/heartbeat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cpToken}`,
        },
        body: JSON.stringify({
          host_id: doc.host_id,
          hostname: doc.hostname,
          ips: doc.ips,
          port: doc.port,
          api_token: this.apiToken,
          bots: doc.bots,
          schedules: this.ctx.schedules?.listSummaries({ includeDisabled: true }) ?? [],
          version: "2.0",
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as {
        mailbox?: Array<{ id: string; targetBot: string; kind: "room_turn" | "peer_send"; payload: Record<string, unknown> }>;
        butler?: { address?: string; epoch?: number };
        memory_rev?: number;
      };
      if (data.butler?.address) {
        const nextAddr = String(data.butler.address);
        const nextEpoch = typeof data.butler.epoch === "number" ? data.butler.epoch : this.butlerEpoch;
        const changed = nextAddr !== this.activeButlerAddress || nextEpoch !== this.butlerEpoch;
        this.activeButlerAddress = nextAddr;
        this.butlerEpoch = nextEpoch;
        if (changed || !this.bundlesSynced) {
          this.syncLocalBotBundles();
        }
      } else if (!this.bundlesSynced) {
        this.syncLocalBotBundles();
      }
      if (typeof data.memory_rev === "number" && (this.lastMemoryRev < 0 || data.memory_rev !== this.lastMemoryRev)) {
        void this.syncMemoryFromControlPlane().catch(() => undefined);
      }
      if (Array.isArray(data.mailbox) && data.mailbox.length > 0) {
        for (const item of data.mailbox) {
          void this.processMailboxItem(item).catch(() => undefined);
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      this.cpSyncInFlight = false;
      if (this.cpSyncPending && !this.stopped) {
        const urgent = this.cpSyncPendingUrgent;
        this.cpSyncPending = false;
        this.cpSyncPendingUrgent = false;
        this.scheduleControlPlaneSync({ substateOnly: !urgent });
      }
    }
  }

  /**
   * Event-driven status push to Control Plane so transitions reach `/v1/fleet`
   * immediately instead of waiting for the 15s keepalive heartbeat.
   */
  scheduleControlPlaneSync(opts?: { substateOnly?: boolean }): void {
    if (this.stopped || !this.cpUrl || !this.cpToken) return;
    const urgent = !opts?.substateOnly;
    if (this.cpSyncInFlight) {
      this.cpSyncPending = true;
      if (urgent) this.cpSyncPendingUrgent = true;
      return;
    }
    const delayMs = urgent ? 50 : 250;
    if (this.cpSyncTimer) {
      if (!urgent) return;
      clearTimeout(this.cpSyncTimer);
      this.cpSyncTimer = null;
    }
    this.cpSyncTimer = setTimeout(() => {
      this.cpSyncTimer = null;
      if (this.stopped) return;
      void this.sendControlPlaneHeartbeat().catch(() => undefined);
    }, delayMs);
    this.cpSyncTimer.unref?.();
  }

  hasControlPlane(): boolean {
    return Boolean(this.cpUrl && this.cpToken);
  }

  async syncMemoryFromControlPlane(): Promise<{
    rev: number;
    entries: ControlPlaneMemoryEntry[];
    proposals: ControlPlaneMemoryProposal[];
  } | null> {
    if (this.stopped || !this.cpUrl || !this.cpToken || this.memorySyncing) return null;
    this.memorySyncing = true;
    try {
      const res = await fetch(`${this.cpUrl}/v1/memory/sync`, {
        headers: { authorization: `Bearer ${this.cpToken}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        rev?: number;
        entries?: ControlPlaneMemoryEntry[];
        proposals?: ControlPlaneMemoryProposal[];
      };
      const payload = {
        rev: Number(data.rev ?? 0),
        entries: Array.isArray(data.entries) ? data.entries : [],
        proposals: Array.isArray(data.proposals) ? data.proposals : [],
      };
      this.lastMemoryRev = payload.rev;
      this.ctx.megrezMemory?.applyControlPlaneSync(payload);
      return payload;
    } catch {
      return null;
    } finally {
      this.memorySyncing = false;
    }
  }

  async mutateControlPlaneMemory(
    input: MutateSharedMemoryInput,
  ): Promise<{ ok: boolean; rev?: number; entry?: ControlPlaneMemoryEntry | null; changes?: number; reason?: string }> {
    if (!this.cpUrl || !this.cpToken) {
      return { ok: false, reason: "Control Plane not configured" };
    }
    const res = await fetch(`${this.cpUrl}/v1/memory/mutate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
      },
      body: JSON.stringify({
        action: input.action,
        scope: input.scope,
        id: input.id,
        match: input.match,
        topic: input.topic,
        text: input.text,
        tags: input.tags,
        pinned: input.pinned,
        until: input.until,
        actor: input.actor,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      rev?: number;
      entry?: ControlPlaneMemoryEntry | null;
      changes?: number;
      reason?: string;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ok: false, reason: data.reason || data.error || `HTTP ${res.status}` };
    }
    await this.syncMemoryFromControlPlane();
    return { ok: true, rev: data.rev, entry: data.entry ?? null, changes: data.changes };
  }

  async submitControlPlaneProposal(input: {
    fromBot: string;
    targetScope: "global";
    action?: "add" | "replace" | "forget";
    topic?: string;
    text: string;
    matchText?: string;
    tags?: string[];
    reason?: string;
  }): Promise<{ ok: boolean; proposal?: ControlPlaneMemoryProposal; deduplicated?: boolean; reason?: string }> {
    if (!this.cpUrl || !this.cpToken) {
      return { ok: false, reason: "Control Plane not configured" };
    }
    const res = await fetch(`${this.cpUrl}/v1/memory/proposals`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
      },
      body: JSON.stringify({
        from_bot: input.fromBot,
        target_scope: input.targetScope,
        action: input.action ?? "add",
        topic: input.topic ?? "",
        text: input.text,
        match_text: input.matchText,
        tags: input.tags ?? [],
        reason: input.reason ?? "",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      proposal?: ControlPlaneMemoryProposal;
      deduplicated?: boolean;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ok: false, reason: data.error || `HTTP ${res.status}` };
    }
    await this.syncMemoryFromControlPlane();
    return { ok: true, proposal: data.proposal, deduplicated: Boolean(data.deduplicated) };
  }

  async reviewControlPlaneProposal(
    id: string,
    decision: "approve" | "reject",
    reviewer: string,
    reason?: string,
  ): Promise<{ ok: boolean; rev?: number; proposal?: ControlPlaneMemoryProposal; reason?: string }> {
    if (!this.cpUrl || !this.cpToken) {
      return { ok: false, reason: "Control Plane not configured" };
    }
    const res = await fetch(`${this.cpUrl}/v1/memory/proposals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
      },
      body: JSON.stringify({ reviewer, reason }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      rev?: number;
      proposal?: ControlPlaneMemoryProposal;
      reason?: string;
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ok: false, reason: data.reason || data.error || `HTTP ${res.status}` };
    }
    await this.syncMemoryFromControlPlane();
    return { ok: true, rev: data.rev, proposal: data.proposal };
  }

  async proxyRemoteBotMemory(
    address: string,
    op: "inspect" | "mutate",
    payload: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const parsed = parseBotAddress(address, this.hostId);
    if (parsed.hostId.toLowerCase() === this.hostId.toLowerCase()) {
      return this.handleIncomingPeerRpc(
        op === "inspect" ? "peer.memory_inspect" : "peer.memory_mutate",
        { bot_id: parsed.botId, ...payload },
      );
    }
    if (this.cpUrl && this.cpToken) {
      const res = await fetch(`${this.cpUrl}/v1/bots/${encodeURIComponent(parsed.canonical)}/memory`, {
        method: op === "inspect" ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cpToken}`,
        },
        ...(op === "mutate" ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.ok === false) {
        throw new Error(String(data.error || data.reason || `HTTP ${res.status}`));
      }
      return data;
    }
    return this.callPeerRpc<Record<string, unknown>>(
      parsed.hostId,
      op === "inspect" ? "peer.memory_inspect" : "peer.memory_mutate",
      { bot_id: parsed.botId, ...payload },
    );
  }

  private async processMailboxItem(item: {
    id: string;
    targetBot: string;
    kind: "room_turn" | "peer_send";
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.cpUrl || !this.cpToken) return;
    const rpcMethod = item.kind === "room_turn" ? "peer.room_turn" : "peer.send_message";
    const result = (await this.handleIncomingPeerRpc(rpcMethod, item.payload)) as {
      bot_name?: string;
      text?: string;
      error?: string;
    };
    const replyText = String(result?.error || result?.text || "").trim();
    await fetch(`${this.cpUrl}/v1/mailbox/ack`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
      },
      body: JSON.stringify({
        id: item.id,
        failed: Boolean(result.error),
        room_id: typeof item.payload.room_id === "string" ? item.payload.room_id : undefined,
        sender: `${item.targetBot}@${this.hostId}`,
        sender_name: result?.bot_name || item.targetBot,
        sender_host: this.hostId,
        reply_text: replyText && !replyText.includes("[PASS]") ? replyText : undefined,
      }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.health?.claim("federation", this.ctx);
    await this.registerFederationTools();
    if (this.enableHerdrCore) {
      this.hc = new HcClient();
      void this.advertiseLocalHost().catch(() => undefined);
      this.advertiseTimer = setInterval(() => {
        void this.advertiseLocalHost().catch(() => undefined);
      }, 60_000);
      this.advertiseTimer.unref?.();
    }
    if (this.cpUrl && this.cpToken) {
      // Short boot delay ensures sibling `team` & `herdrBridge` plugins are mounted before the first heartbeat.
      const bootBeat = () => {
        if (this.stopped) return;
        void this.sendControlPlaneHeartbeat().catch(() => undefined);
      };
      const initTimer = setTimeout(bootBeat, 120);
      initTimer.unref?.();
      this.cpHeartbeatTimer = setInterval(bootBeat, this.cpIntervalMs);
      this.cpHeartbeatTimer.unref?.();
      if (typeof this.ctx.team?.onBotStatusChange === "function") {
        this.offStatusEvents = this.ctx.team.onBotStatusChange((ev) => {
          this.scheduleControlPlaneSync({ substateOnly: ev.substateOnly });
        });
      } else if (typeof this.ctx.lifeline?.onBotStatusChange === "function") {
        this.offStatusEvents = this.ctx.lifeline.onBotStatusChange(() => {
          this.scheduleControlPlaneSync({ substateOnly: false });
        });
      }
    } else {
      const initBundles = setTimeout(() => {
        if (!this.stopped) this.syncLocalBotBundles();
      }, 150);
      initBundles.unref?.();
    }
    reporter?.ok(`host=${this.hostId} port=${this.port}${this.cpUrl ? ` cp=${this.cpUrl}` : ""}`);
  }

  syncLocalBotBundles(): void {
    const bots = this.ctx.team?.listBots() ?? [];
    if (bots.length === 0) return;
    this.ctx.lifeline?.syncAllBotBundles(bots);
    this.bundlesSynced = true;
  }

  protected async stop(): Promise<void> {
    this.stopped = true;
    if (this.advertiseTimer) {
      clearInterval(this.advertiseTimer);
      this.advertiseTimer = null;
    }
    if (this.cpHeartbeatTimer) {
      clearInterval(this.cpHeartbeatTimer);
      this.cpHeartbeatTimer = null;
    }
    if (this.cpSyncTimer) {
      clearTimeout(this.cpSyncTimer);
      this.cpSyncTimer = null;
    }
    this.offStatusEvents?.();
    this.offStatusEvents = null;
    this.hc?.close();
    this.hc = null;
    this.db.close();
  }

  getLocalBotSummaries(): HostBotSummary[] {
    const bots = this.ctx.team?.listBots() ?? [];
    const defaultWs = this.ctx.lifeline.workspaceRoot;
    return bots.map((b) => {
      const dmKey = `dm:${b.id}`;
      const sel = this.ctx.lifeline?.getModelSelection(dmKey);
      const provider = sel?.provider ?? b.provider ?? this.ctx.mizar?.defaultProvider ?? "default";
      const model = sel?.model ?? b.model ?? this.ctx.mizar?.defaultModel ?? "default";
      const live =
        typeof this.ctx.team?.getBotLiveStatusDetail === "function"
          ? this.ctx.team.getBotLiveStatusDetail(b.id)
          : null;
      const fallbackBusy = Boolean(this.ctx.lifeline?.isBusy(dmKey));
      const fallbackStatus: BotDetailedStatus =
        this.ctx.team?.getBotLiveStatus(b.id) ?? (fallbackBusy ? "working" : "idle");
      const status = live?.status ?? fallbackStatus;
      const primaryState = live?.primaryState ?? derivePrimaryState(status);
      return {
        id: b.id,
        ...(b.uuid ? { uuid: b.uuid } : {}),
        address: `${b.id}@${this.hostId}`,
        hostId: this.hostId,
        name: b.name || b.id,
        engine: b.engine ?? "mizar",
        role: b.role ?? "",
        profile: b.profile ?? (this.ctx.team?.isMainBot(b.id) ? "main" : "custom"),
        isMain: Boolean(this.ctx.team?.isMainBot(b.id)),
        private: Boolean(b.private),
        status,
        primaryState,
        substate: live?.substate ?? (status === "working" ? "think" : null),
        activeCount: live?.activeCount ?? (status === "working" ? 1 : 0),
        queuedCount: live?.queuedCount ?? (this.ctx.lifeline?.getQueueLength(dmKey) ?? 0),
        activeSessions: live?.activeSessions ?? (fallbackBusy ? [dmKey] : []),
        severity: live?.severity ?? null,
        ...(live?.reason ? { statusReason: live.reason } : {}),
        dmDoneAt: live?.dmDoneAt ?? (this.ctx.lifeline?.getBotDmDoneAt?.(b.id) ?? 0),
        cwd: b.cwd ?? defaultWs,
        model: b.engine === "agy" ? (sel?.model ?? b.model ?? "agy") : `${provider}/${model}`,
        lastActiveAt: this.ctx.lifeline?.getBotLastActiveAt(b.id) ?? 0,
      };
    });
  }

  buildLocalHostDoc(): HostDocPayload {
    return {
      version: 1,
      host_id: this.hostId,
      hostname: os.hostname(),
      port: this.port,
      ips: collectPrivateIPv4s(),
      control_socket: this.ctx.control?.socketPath ?? null,
      pid: process.pid,
      bots: this.getLocalBotSummaries(),
      rooms: this.listLocalRooms().map((r) => ({
        id: r.id,
        name: r.name,
        members: r.members,
        steward: r.steward,
        anchorHost: r.anchorHost,
      })),
      updated_at: Date.now(),
    };
  }

  async advertiseLocalHost(): Promise<boolean> {
    if (this.cpUrl && this.cpToken) {
      void this.sendControlPlaneHeartbeat().catch(() => undefined);
    }
    if (!this.enableHerdrCore || !this.hc) return Boolean(this.cpUrl && this.cpToken);
    const doc = this.buildLocalHostDoc();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const cur = await this.hc.call<{ version?: number }>(
          "doc.get",
          { name: MEGREZ_HOST_DOC },
          4_000,
        );
        await this.hc.call(
          "doc.set",
          {
            name: MEGREZ_HOST_DOC,
            value: doc,
            version: Number(cur?.version ?? 0),
          },
          4_000,
        );
        return true;
      } catch {
        // Retry once on CAS conflict
      }
    }
    return false;
  }

  registerStaticPeer(peer: DiscoveredPeer): void {
    this.staticPeers.set(peer.hostId.toLowerCase(), peer);
  }

  async discoverPeers(opts?: { force?: boolean }): Promise<DiscoveredPeer[]> {
    const localDoc = this.buildLocalHostDoc();
    const localPeer: DiscoveredPeer = {
      hostId: this.hostId,
      hcName: "local",
      state: "local",
      ips: ["127.0.0.1", ...localDoc.ips],
      port: this.port,
      token: this.apiToken,
      controlSocket: localDoc.control_socket,
      bots: localDoc.bots,
      rooms: localDoc.rooms,
      updatedAt: localDoc.updated_at,
    };

    const mergedStatic = [...this.staticPeers.values()];

    // Fast path: fetch peer directory directly from thin cloud Control Plane when configured.
    if (this.cpUrl && this.cpToken) {
      try {
        const res = await fetch(`${this.cpUrl}/v1/fleet`, {
          headers: { authorization: `Bearer ${this.cpToken}` },
          signal: AbortSignal.timeout(3_000),
        });
        if (res.ok) {
          const snap = (await res.json()) as {
            hosts?: Array<{
              hostId: string;
              online?: boolean;
              ips?: string[];
              tcpAddr?: string | null;
              port?: number;
              token?: string;
              bots?: HostBotSummary[];
              lastSeenAt?: number;
            }>;
          };
          const cpPeers: DiscoveredPeer[] = [];
          for (const h of snap.hosts ?? []) {
            if (!h.hostId || h.hostId.toLowerCase() === this.hostId) continue;
            const preferredIp = h.tcpAddr ? h.tcpAddr.split(":")[0] : null;
            const ips = Array.from(new Set([...(preferredIp ? [preferredIp] : []), ...(h.ips ?? [])]));
            cpPeers.push({
              hostId: h.hostId.toLowerCase(),
              hcName: h.hostId.toLowerCase(),
              state: h.online ? "connected" : "offline",
              ips,
              port: Number(h.port || DEFAULT_HERDR_BRIDGE_PORT),
              token: h.token ?? null,
              controlSocket: null,
              bots: Array.isArray(h.bots) ? h.bots : [],
              rooms: [],
              updatedAt: Number(h.lastSeenAt || 0),
            });
          }
          return [localPeer, ...mergedStatic, ...cpPeers];
        }
      } catch {
        // Fall through to hc trust-ring discovery when Control Plane is unreachable.
      }
    }

    if (!this.enableHerdrCore || !this.hc) {
      return [localPeer, ...mergedStatic];
    }

    const now = Date.now();
    if (!opts?.force && this.peersCache && now - this.peersCache.at < 15_000) {
      return [localPeer, ...mergedStatic, ...this.peersCache.peers];
    }

    const remotePeers: DiscoveredPeer[] = [];
    try {
      const res = await this.hc.call<{
        machines?: Array<{ name?: string; state?: string; host?: string }>;
      }>("machine.list", {}, 5_000);
      const machines = res?.machines ?? [];

      await Promise.all(
        machines.map(async (m) => {
          const hcName = String(m.name ?? "").trim();
          if (!hcName) return;
          if (m.state !== "connected") {
            remotePeers.push({
              hostId: hcName,
              hcName,
              state: "offline",
              ips: [],
              port: DEFAULT_HERDR_BRIDGE_PORT,
              token: null,
              controlSocket: null,
              bots: [],
              rooms: [],
              updatedAt: 0,
            });
            return;
          }
          try {
            const [docRes, metaRes, tokRes] = await Promise.all([
              this.hc!.call<{ value?: unknown; content?: string }>(
                "doc.get",
                { name: MEGREZ_HOST_DOC, on: hcName },
                4_000,
              ).catch(() => null),
              this.hc!.call<{ text?: string; content?: string }>(
                "file.read",
                { path: ".megrez/herdr-bridge.json", on: hcName },
                4_000,
              ).catch(() => null),
              this.hc!.call<{ text?: string; content?: string }>(
                "file.read",
                { path: ".megrez/api-token", on: hcName },
                4_000,
              ).catch(() => null),
            ]);
            let parsed: Partial<HostDocPayload> | null = null;
            const docVal = docRes?.value ?? docRes?.content;
            if (docVal && typeof docVal === "object") {
              parsed = docVal as Partial<HostDocPayload>;
            } else if (typeof docVal === "string" && docVal.trim()) {
              parsed = JSON.parse(docVal) as Partial<HostDocPayload>;
            }
            if (!parsed) {
              const rawMeta = String(metaRes?.text ?? metaRes?.content ?? "").trim();
              if (rawMeta) parsed = JSON.parse(rawMeta) as Partial<HostDocPayload>;
            }
            if (!parsed) return;
            const token = String(tokRes?.text ?? tokRes?.content ?? "").trim() || null;
            const peerHostId = String(parsed.host_id || hcName).trim().toLowerCase();
            if (peerHostId === this.hostId) return;
            remotePeers.push({
              hostId: peerHostId,
              hcName,
              state: "connected",
              ips: Array.isArray(parsed.ips) ? parsed.ips : [],
              port: Number(parsed.port || DEFAULT_HERDR_BRIDGE_PORT),
              token,
              controlSocket: parsed.control_socket ?? null,
              bots: Array.isArray(parsed.bots) ? parsed.bots : [],
              rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
              updatedAt: Number(parsed.updated_at || 0),
            });
          } catch {
            // Machine doesn't run Megrez yet; skip cleanly.
          }
        }),
      );
    } catch {
      // hc unavailable; return local peer cleanly.
    }

    this.peersCache = { at: now, peers: remotePeers };
    return [localPeer, ...remotePeers];
  }

  async callPeerRpc<T = Record<string, unknown>>(
    targetHost: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 120_000,
  ): Promise<T> {
    const cleanHost = String(targetHost || "").trim().toLowerCase();
    if (!cleanHost || cleanHost === "local" || cleanHost === this.hostId) {
      return (await this.handleIncomingPeerRpc(method, params)) as T;
    }

    const peers = await this.discoverPeers();
    const peer = peers.find(
      (p) => p.hostId === cleanHost || p.hcName.toLowerCase() === cleanHost,
    );
    if (!peer || peer.state === "offline") {
      throw new Error(`Trusted host "${targetHost}" is offline or has no running Megrez instance.`);
    }

    // 1. Try direct TCP over LAN / EasyTier / Tailscale first.
    if (peer.token && peer.ips.length > 0) {
      for (const ip of peer.ips) {
        try {
          return await callTcpJsonRpc<T>({
            host: ip,
            port: peer.port,
            token: peer.token,
            method,
            params,
            connectTimeoutMs: 2_000,
            timeoutMs,
          });
        } catch {
          // Try next IP or fall back to herdr-core authenticated SSH exec below.
        }
      }
    }

    // 2. Fallback: herdr-core `hc exec --on <hcName>` against peer's local ~/.megrez/control.sock.
    const bodyB64 = Buffer.from(JSON.stringify({ method, params }), "utf8").toString("base64");
    const nodeOneLiner = [
      'const http=require("node:http"),os=require("node:os"),path=require("node:path");',
      'const sock=path.join(process.env.MEGREZ_HOME||path.join(os.homedir(),".megrez"),"control.sock");',
      `const payload=Buffer.from("${bodyB64}","base64");`,
      'const req=http.request({socketPath:sock,method:"POST",path:"/federation/rpc",headers:{"content-type":"application/json","content-length":payload.length}},res=>{let d="";res.on("data",c=>d+=c);res.on("end",()=>{process.stdout.write(d);process.exit(res.statusCode>=400?1:0);});});',
      'req.on("error",e=>{process.stderr.write(e.message);process.exit(1);});',
      "req.write(payload);req.end();",
    ].join("");

    const { stdout } = await execFileAsync(
      "hc",
      ["exec", "--on", peer.hcName, "--", "node", "-e", nodeOneLiner],
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env,
          PATH: `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
        },
      },
    );
    const parsed = JSON.parse(stdout || "{}") as { ok?: boolean; result?: T; error?: string };
    if (parsed.ok === false) {
      throw new Error(parsed.error || `Remote peer RPC ${method} failed on ${peer.hostId}`);
    }
    return (parsed.result ?? parsed) as T;
  }

  private resolvePeerBot(botId: string) {
    const team = this.ctx.team;
    const bot = botId ? team?.findBotByRef(botId) : team?.getDefaultBot();
    if (!bot) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
    return bot;
  }

  async handleIncomingPeerRpc(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case "peer.ping":
        return { ok: true, host_id: this.hostId, ts: Date.now() };

      case "peer.bots":
        return { ok: true, host_id: this.hostId, bots: this.getLocalBotSummaries() };

      case "peer.room_turn": {
        const botId = String(params.bot_id ?? "").trim();
        const roomId = String(params.room_id ?? "").trim();
        const roomName = String(params.room_name ?? roomId).trim();
        const fromLabel = String(params.from ?? "owner").trim();
        const text = String(params.text ?? "").trim();
        const recentContext = String(params.recent_context ?? "").trim();
        const bot = this.resolvePeerBot(botId);
        const lifelineKey = `room:fed:${roomId}:${bot.id}`;
        const input = groupInput({
          speaker: fromLabel, text, source: String(params.message_seq ?? ""),
          channel: "Federated Room: " + roomName + " (" + roomId + ")",
        }, recentContext);
        const messageId = String(params.message_id || "");
        if (!messageId) throw new Error("Missing room message id");
        const key = JSON.stringify([params.anchor_host, roomId, bot.id, messageId]);
        return this.turns.run(key, async () => {
          const res = await this.ctx.lifeline.sendTurn({
            lifelineKey,
            bot,
            isMainBot: this.ctx.team?.isMainBot(bot.id),
            isGroup: true,
            roomId: `fed:${roomId}`,
            platform: "federation",
            channelId: roomId,
            userId: fromLabel,
            userName: fromLabel,
            isOwner: true,
            allowHostToolsInGroup: true,
            input: input + "\nReply concisely as " + bot.name + ". If nothing needs your input, reply [PASS].",
            extraPromptSection: this.ctx.team?.getExtraPromptForBot(bot.id),
            disabledTools: this.ctx.team?.getDisabledToolsForBot(bot.id),
            preTurnNotices: this.ctx.team?.consumePendingNotesForBot(bot.id),
          });
          return {
            ok: !res.error,
            bot_id: bot.id,
            bot_name: bot.name,
            host_id: this.hostId,
            address: `${bot.id}@${this.hostId}`,
            text: (res.text ?? "").trim(),
            error: res.error ?? null,
          };
        });
      }

      case "peer.send":
      case "peer.send_message": {
        const botId = String(params.bot_id ?? "").trim();
        const from = String(params.from ?? "peer").trim();
        const goal = String(params.text ?? params.goal ?? "").trim();
        const ownerQuote =
          typeof params.owner_quote === "string" ? params.owner_quote : undefined;
        const acceptanceCriteria = Array.isArray(params.acceptance_criteria)
          ? params.acceptance_criteria.map(String).filter(Boolean)
          : undefined;
        const constraints = Array.isArray(params.constraints)
          ? params.constraints.map(String).filter(Boolean)
          : undefined;
        const verify = Boolean(params.verify);
        const delegationDepth = Math.max(1, Number(params.delegation_depth ?? 1));
        const bot = this.ctx.team?.findBotByRef(botId) ?? this.ctx.team?.getDefaultBot();
        if (!bot) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
        const dmKey = `dm:${bot.id}`;
        const hasStructured =
          Boolean(ownerQuote) ||
          Boolean(acceptanceCriteria?.length) ||
          Boolean(constraints?.length);
        const openingInput = hasStructured
          ? buildDelegationPrompt({
              from,
              goal,
              ownerQuote,
              acceptanceCriteria,
              constraints,
            })
          : `[Cross-host request from ${from}]\n${goal}`;

        let res = await this.ctx.lifeline.sendTurn({
          lifelineKey: dmKey,
          bot,
          isMainBot: this.ctx.team?.isMainBot(bot.id),
          isGroup: false,
          platform: "federation",
          channelId: dmKey,
          userId: from,
          userName: from,
          isOwner: true,
          triggerSource: "peer",
          injectAsSystemReminder: true,
          systemReminderSource: "delegation",
          delegationDepth,
          input: openingInput,
          extraPromptSection: this.ctx.team?.getExtraPromptForBot(bot.id),
          disabledTools: this.ctx.team?.getDisabledToolsForBot(bot.id),
          preTurnNotices: this.ctx.team?.consumePendingNotesForBot(bot.id),
        });

        let verification: { passed: boolean; summary: string; retried: boolean } | undefined;
        if (verify && !res.error && (res.text ?? "").trim()) {
          const verifyKey = `verify:${bot.id}:${Date.now()}`;
          const botModelSel = this.ctx.lifeline.getModelSelection(`dm:${bot.id}`);
          const vRes = await this.ctx.lifeline.sendTurn({
            lifelineKey: verifyKey,
            bot,
            isMainBot: false,
            isGroup: false,
            platform: "verify",
            channelId: verifyKey,
            userId: "verifier",
            userName: "Read-only Verifier",
            isOwner: true,
            ...(botModelSel?.provider ? { provider: botModelSel.provider } : {}),
            ...(botModelSel?.model ? { model: botModelSel.model } : {}),
            triggerSource: "verify",
            verifyMode: true,
            delegationDepth: delegationDepth + 1,
            input: buildVerifierPrompt({
              goal,
              ownerQuote,
              acceptanceCriteria,
              constraints,
              workerAddress: `${bot.id}@${this.hostId}`,
              workerOutput: res.text ?? "",
            }),
          });
          const verdict = parseVerifierVerdict(vRes.text ?? "");
          if (!verdict.passed) {
            res = await this.ctx.lifeline.sendTurn({
              lifelineKey: dmKey,
              bot,
              isMainBot: this.ctx.team?.isMainBot(bot.id),
              isGroup: false,
              platform: "federation",
              channelId: dmKey,
              userId: "verifier",
              userName: "Verifier Feedback",
              isOwner: true,
              triggerSource: "peer",
              injectAsSystemReminder: true,
              systemReminderSource: "delegation",
              delegationDepth,
              input: `[Verifier rejected your submission — fix these issues and re-verify]\n${verdict.summary}`,
            });
            verification = { passed: false, summary: verdict.summary, retried: true };
          } else {
            verification = { passed: true, summary: verdict.summary, retried: false };
          }
        }

        return {
          ok: !res.error,
          bot_id: bot.id,
          bot_name: bot.name,
          host_id: this.hostId,
          text: (res.text ?? "").trim(),
          ...(verification ? { verification } : {}),
          error: res.error ?? null,
        };
      }

      case "peer.memory_inspect": {
        const botId = String(params.bot_id ?? "").trim();
        const bot = this.ctx.team?.findBotByRef(botId) ?? this.ctx.team?.getDefaultBot();
        if (!bot) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
        const data = this.ctx.megrezMemory?.inspectBotLocalMemory(bot.id) ?? { resident: [], topics: [] };
        return { ok: true, bot_id: bot.id, host_id: this.hostId, memory: data };
      }

      case "peer.memory_mutate": {
        const botId = String(params.bot_id ?? "").trim();
        const bot = this.ctx.team?.findBotByRef(botId) ?? this.ctx.team?.getDefaultBot();
        if (!bot) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
        if (!this.ctx.megrezMemory) throw new Error("Memory service unavailable");
        const result = await this.ctx.megrezMemory.mutateLocalBotMemory(bot.id, params);
        return { ...result, bot_id: bot.id, host_id: this.hostId };
      }

      case "peer.hc_event": {
        const botId = String(params.bot_id ?? "").trim();
        const input = String(params.input ?? "").trim();
        const idempotencyKey =
          typeof params.idempotency_key === "string" && params.idempotency_key.trim()
            ? params.idempotency_key.trim()
            : undefined;
        const from = String(params.from ?? "hc-events").trim();
        const bot = this.ctx.team?.findBotByRef(botId) ?? this.ctx.team?.getDefaultBot();
        if (!bot) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
        if (!input) return { ok: true, deduplicated: true };
        if (!this.ctx.inbox) throw new Error("Inbox service unavailable");
        const res = this.ctx.inbox.enqueue({
          idempotencyKey,
          sessionKey: `dm:${bot.id}`,
          origin: "system",
          botId: bot.id,
          payload: {
            input,
            platform: "hc",
            channelId: `dm:${bot.id}`,
            userId: "hc-events",
            userName: from,
            isOwner: true,
            terminal: typeof params.terminal === "string" ? params.terminal : undefined,
            workId: typeof params.work_id === "string" ? params.work_id : undefined,
            eventKind: typeof params.event_kind === "string" ? params.event_kind : undefined,
          },
        });
        return {
          ok: true,
          bot_id: bot.id,
          host_id: this.hostId,
          deduplicated: res.deduplicated,
        };
      }

      default:
        throw new Error(`Unknown peer RPC method: ${method}`);
    }
  }

  /**
   * Deliver an `hc` child terminal lifecycle event to an owner Bot on another host,
   * falling back to Control Plane durable mailbox when the target host is offline/asleep.
   */
  async deliverHcEventToHost(opts: {
    targetHostId: string;
    targetBotId: string;
    idempotencyKey: string;
    from: string;
    terminal: string;
    workId?: string | null;
    eventKind: string;
    input: string;
  }): Promise<boolean> {
    try {
      await this.callPeerRpc(
        opts.targetHostId,
        "peer.hc_event",
        {
          bot_id: opts.targetBotId,
          idempotency_key: opts.idempotencyKey,
          from: opts.from,
          terminal: opts.terminal,
          ...(opts.workId ? { work_id: opts.workId } : {}),
          event_kind: opts.eventKind,
          input: opts.input,
        },
        15_000,
      );
      return true;
    } catch {
      if (this.cpUrl && this.cpToken) {
        try {
          const res = await fetch(`${this.cpUrl}/v1/mailbox/send`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${this.cpToken}`,
            },
            body: JSON.stringify({
              target_host: opts.targetHostId,
              target_bot: opts.targetBotId,
              kind: "peer_send",
              payload: {
                bot_id: opts.targetBotId,
                from: opts.from,
                text: opts.input,
              },
            }),
            signal: AbortSignal.timeout(5_000),
          });
          return res.ok;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  // ── Federated Group Rooms ──

  listLocalRooms(): FederatedRoomRecord[] {
    return roomStore.listRooms(this.db);
  }

  getRoom(roomId: string): FederatedRoomRecord | null {
    return roomStore.getRoom(this.db, roomId);
  }

  createRoom(opts: Record<string, unknown>): FederatedRoomRecord {
    const rec = roomStore.insertRoom(this.db, this.hostId, roomSettings(opts, undefined, this.hostId));
    this.emitRoomEvent("room.updated", { room: rec });
    void this.advertiseLocalHost().catch(() => undefined);
    return rec;
  }

  updateRoom(roomId: string, patch: Record<string, unknown>): FederatedRoomRecord {
    const existing = this.getRoom(roomId);
    if (!existing) throw new Error("Room not found: " + roomId);
    const updated = updateRoom(this.db, "fed_rooms", existing, roomSettings(patch, existing, this.hostId));
    for (const member of existing.members) {
      if (!updated.members.includes(member)) this.groupMemory.forget(roomId, member);
    }
    this.emitRoomEvent("room.updated", { room: updated });
    void this.advertiseLocalHost().catch(() => undefined);
    return updated;
  }

  deleteRoom(roomId: string): boolean {
    if (roomStore.deleteRoom(this.db, roomId)) {
      this.groupMemory.forget(roomId);
      this.emitRoomEvent("room.deleted", { room_id: roomId });
      void this.advertiseLocalHost().catch(() => undefined);
      return true;
    }
    return false;
  }

  listRoomMessages(roomId: string, limit = 80): FederatedRoomMessage[] {
    return roomStore.listMessages(this.db, roomId, limit);
  }

  private appendRoomMessage(
    roomId: string,
    msg: Omit<FederatedRoomMessage, "id" | "roomId" | "seq" | "createdAt">,
  ): FederatedRoomMessage {
    if (this.stopped) {
      return {
        id: `rmsg-stopped`,
        roomId,
        seq: 0,
        sender: msg.sender,
        senderName: msg.senderName,
        senderHost: msg.senderHost,
        role: msg.role,
        text: msg.text,
        createdAt: Date.now(),
      };
    }
    const full = roomStore.appendMessage(this.db, roomId, msg);
    this.emitRoomEvent("room.message", { room_id: roomId, message: full });
    return full;
  }


  async postToRoom(
    roomId: string,
    opts: {
      text: string;
      sender?: string;
      senderName?: string;
      targets?: string[];
      wait?: boolean;
    },
  ): Promise<{ userMessage: FederatedRoomMessage; dispatched: string[]; replies?: FederatedRoomMessage[] }> {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room "${roomId}" not found`);
    const text = String(opts.text ?? "").trim();
    if (!text) throw new Error("Message text is required");

    const targets = resolveRoomTargets(room, text, opts.targets);

    const userMessage = this.appendRoomMessage(roomId, {
      sender: opts.sender || "owner",
      senderName: opts.senderName || "Owner",
      senderHost: this.hostId,
      role: "user",
      text,
    });

    const { tasks, replies } = dispatchFederatedRoom(this, {
      room, roomId, text, userMessage, targets,
      memory: this.groupMemory,
      question: this.groupMemory.begin(roomId, "project", {
        speaker: userMessage.sender, source: String(userMessage.seq), text,
      }, true),
      parseAddress: (member) => parseBotAddress(member, this.hostId),
      stopped: () => this.stopped,
      emit: (event, payload) => this.emitRoomEvent(event, payload),
      append: (id, message) => this.appendRoomMessage(id, message),
      warn: (message) => logger.warn(message),
    });

    if (opts.wait) {
      await Promise.all(tasks);
      return { userMessage, dispatched: targets, replies };
    }
    return { userMessage, dispatched: targets };
  }

  private async registerFederationTools(): Promise<void> {
    const tools = this.ctx.agentTools;

    await tools.registerTool<Record<string, never>>(
      {
        name: "federation_list_bots",
        capability: "team-collab",
        description:
          "List all autonomous Bots across this machine and all herdr-core trusted peer machines (address format: bot@host).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: true, idempotentHint: true },
        promptSnippet: "List autonomous Bots across all trusted hosts (bot@host).",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const peers = await this.discoverPeers({ force: true });
          const lines: string[] = ["## Trusted Fleet Hosts & Autonomous Bots"];
          for (const p of peers) {
            lines.push(`\n### ${p.hostId} (${p.state})`);
            if (p.bots.length === 0) {
              lines.push("- (no bots advertised)");
            } else {
              for (const b of p.bots) {
                if (b.private) continue;
                lines.push(
                  `- **${b.address}** (${b.name})${b.uuid ? ` · uuid=${b.uuid}` : ""} · status=${b.status} · cwd=${b.cwd}${b.role ? ` · ${b.role}` : ""}`,
                );
              }
            }
          }
          return lines.join("\n");
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      to: string;
      message: string;
      owner_quote?: string;
      acceptance_criteria?: string[];
      constraints?: string[];
      verify?: boolean;
    }>(
      {
        name: "federation_send",
        capability: "team-collab",
        description:
          "Send a task or question directly to an autonomous Bot on another trusted host using `bot@host` addressing and receive its reply. Optionally attach verbatim owner_quote, acceptance_criteria, constraints, and verify=true for read-only Verifier review.",
        exposure: "direct",
        defaultActive: false,
        promptSnippet: "Send a direct cross-host request to another autonomous bot (`bot@host`).",
        parameters: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: "Target bot address in `bot@host` format (e.g. `worker@host-b`).",
            },
            message: {
              type: "string",
              description: "Self-contained request, context, and expected output.",
            },
            owner_quote: {
              type: "string",
              description: "Verbatim quote of the owner's original request so code preserves it intact.",
            },
            acceptance_criteria: {
              type: "array",
              items: { type: "string" },
              description: "Concrete acceptance criteria checked before completion.",
            },
            constraints: {
              type: "array",
              items: { type: "string" },
              description: "Explicit constraints or non-goals the worker must obey.",
            },
            verify: {
              type: "boolean",
              description: "When true, run an isolated read-only Verifier pass on the worker's deliverable.",
            },
          },
          required: ["to", "message"],
        },
        execute: async (args, tctx) => {
          const target = parseBotAddress(args.to, this.hostId);
          const from = `${tctx.botId ?? "bot"}@${this.hostId}`;
          const rpcPayload = {
            bot_id: target.botId,
            from,
            text: args.message,
            delegation_depth: 1,
            ...(args.owner_quote ? { owner_quote: args.owner_quote } : {}),
            ...(args.acceptance_criteria?.length
              ? { acceptance_criteria: args.acceptance_criteria }
              : {}),
            ...(args.constraints?.length ? { constraints: args.constraints } : {}),
            ...(args.verify ? { verify: true } : {}),
          };
          try {
            const reply = await this.callPeerRpc<{
              text?: string;
              error?: string;
              verification?: { passed: boolean; summary: string; retried: boolean };
            }>(target.hostId, "peer.send_message", rpcPayload);
            if (reply.error) return `Error from ${target.canonical}: ${reply.error}`;
            const vLine = reply.verification
              ? `\n\n[Verifier: ${reply.verification.passed ? "PASS" : "RETRIED"} — ${reply.verification.summary}]`
              : "";
            return `[Reply from ${target.canonical}]\n${reply.text ?? "(no output)"}${vLine}`;
          } catch (err) {
            // Octopus offline mailbox fallback: queue on Control Plane so sleeping hosts (e.g. closed MBP) receive it on wake!
            if (this.cpUrl && this.cpToken) {
              try {
                const res = await fetch(`${this.cpUrl}/v1/mailbox/send`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.cpToken}`,
                  },
                  body: JSON.stringify({
                    target_host: target.hostId,
                    target_bot: target.botId,
                    kind: "peer_send",
                    payload: rpcPayload,
                  }),
                  signal: AbortSignal.timeout(5_000),
                });
                if (res.ok) {
                  const data = (await res.json()) as { entry?: { id?: string } };
                  return `[Queued in cloud mailbox ${data.entry?.id ?? ""} for ${target.canonical}] Host "${target.hostId}" is currently offline/asleep; your message has been persisted and will auto-deliver as soon as it reconnects.`;
                }
              } catch {
                // fall through to original error
              }
            }
            const msg = err instanceof Error ? err.message : String(err);
            return `Error reaching ${target.canonical}: ${msg}`;
          }
        },
      },
      this.ctx,
    );
  }
}
