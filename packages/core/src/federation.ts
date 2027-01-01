import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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
import { Service } from "./runtime.js";
import { RoomTurnLedger } from "./rooms/turn-ledger.js";
import { groupInput } from "./group-memory/input.js";
import { roomSettings } from "./rooms/settings.js";
import { WorkRelay } from "./work/relay.js";

export const DEFAULT_HERDR_BRIDGE_PORT = 7878;

export interface ChiefAuthority {
  uuid: string;
  epoch: number;
}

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

class PeerRpcRemoteError extends Error {}

class PeerDispatchQueuedError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`Queued in mailbox ${id}`);
    this.id = id;
  }
}

class PeerDispatchRejectedError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

class PeerDispatchUnknownError extends Error {}

/**
 * Autonomous Peer Federation & Multi-Host Group Room Service (`ctx.federation`).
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
  private readonly db: DatabaseSync;
  private readonly turns: RoomTurnLedger;
  private stopped = false;
  private cpHeartbeatTimer: NodeJS.Timeout | null = null;
  private cpSyncTimer: NodeJS.Timeout | null = null;
  private cpSyncInFlight = false;
  private cpSyncPending = false;
  private cpSyncPendingUrgent = false;
  private offStatusEvents: (() => void) | null = null;
  private cpUrl: string | null = null;
  private cpToken: string | null = null;
  private cpIntervalMs = 15_000;
  activeButlerAddress: string = "";
  activeButlerUuid: string = "";
  butlerEpoch: number = 0;
  private lastMemoryRev = -1;
  private memorySyncing = false;
  private bundlesSynced = false;
  private roomListeners = new Set<(event: string, payload: Record<string, unknown>) => void>();
  private readonly workRelay: WorkRelay;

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
    this.resolveControlPlaneConfig(config.controlPlane);
    this.workRelay = new WorkRelay({
      hostId: this.hostId,
      cpUrl: this.cpUrl,
      cpToken: this.cpToken,
      isStopped: () => this.stopped,
      receiveEvent: async (event) => {
        const team = this.ctx.team;
        if (!team) throw new Error("Team service unavailable");
        await team.receiveWorkEvent(event);
      },
      pendingEvents: () => {
        const coordination = this.ctx.team?.coordination;
        return coordination ? coordination.pendingRemoteEvents() : [];
      },
      confirmEvent: (event) => {
        const coordination = this.ctx.team?.coordination;
        if (!coordination) throw new Error("Team coordination unavailable");
        coordination.confirmRemoteEvent(event);
      },
    });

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
    this.turns = new RoomTurnLedger(this.db);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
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

  private applyButlerAppointment(raw: { address?: unknown; uuid?: unknown; epoch?: unknown } | null | undefined): void {
    const address = raw && typeof raw.address === "string" ? raw.address.trim() : "";
    const uuid = raw && typeof raw.uuid === "string" ? raw.uuid.trim() : "";
    const epoch = raw && typeof raw.epoch === "number" && Number.isInteger(raw.epoch) && raw.epoch > 0 ? raw.epoch : 0;
    const valid = Boolean(address && uuid && epoch > 0);
    const nextAddress = valid ? address : "";
    const nextUuid = valid ? uuid : "";
    const nextEpoch = valid ? epoch : 0;
    const changed =
      nextAddress !== this.activeButlerAddress ||
      nextUuid !== this.activeButlerUuid ||
      nextEpoch !== this.butlerEpoch;
    this.activeButlerAddress = nextAddress;
    this.activeButlerUuid = nextUuid;
    this.butlerEpoch = nextEpoch;
    if (changed || !this.bundlesSynced) this.syncLocalBotBundles();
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
      if (!res.ok) {
        this.applyButlerAppointment(null);
        return false;
      }
      const data = (await res.json()) as {
        mailbox?: Array<{ id: string; targetBot: string; kind: string; payload: Record<string, unknown> }>;
        butler?: { address?: unknown; uuid?: unknown; epoch?: unknown } | null;
        memory_rev?: number;
      };
      this.applyButlerAppointment(data.butler);
      if (typeof data.memory_rev === "number" && (this.lastMemoryRev < 0 || data.memory_rev !== this.lastMemoryRev)) {
        void this.syncMemoryFromControlPlane().catch(() => undefined);
      }
      if (Array.isArray(data.mailbox) && data.mailbox.length > 0) {
        for (const item of data.mailbox) {
          void this.processMailboxItem(item).catch(() => undefined);
        }
      }
      this.workRelay.schedule();
      return true;
    } catch {
      this.applyButlerAppointment(null);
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

  async resolveWorkTarget(ref: string): Promise<{ hostId: string; id: string; uuid: string; name: string; private: boolean }> {
    return this.workRelay.resolveWorkTarget(ref);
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
    return this.workRelay.publishWorkReply(input);
  }

  async verifyChannelOwner(platform: string, accountId: string, userId: string): Promise<boolean> {
    const cleanPlatform = String(platform ?? "").trim();
    const cleanAccount = String(accountId ?? "").trim();
    const cleanUser = String(userId ?? "").trim();
    if (!cleanPlatform || !cleanAccount || !cleanUser) {
      throw new Error("Channel owner verification requires platform, accountId and userId");
    }
    if (!this.cpUrl || !this.cpToken) {
      throw new Error("Control Plane not configured; cannot verify channel owner");
    }
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${this.cpUrl}/v1/owner/verify`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cpToken}`,
        },
        body: JSON.stringify({
          platform: cleanPlatform,
          account_id: cleanAccount,
          user_id: cleanUser,
        }),
        signal: AbortSignal.timeout(8_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Control Plane channel owner verification failed: ${msg}`);
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: unknown;
      owner?: unknown;
      error?: unknown;
    } | null;
    if (!res.ok) {
      const reason = data && typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
      throw new Error(`Control Plane channel owner verification failed: ${reason}`);
    }
    if (!data || data.ok !== true || typeof data.owner !== "boolean") {
      throw new Error("Control Plane channel owner verification returned malformed response");
    }
    return data.owner;
  }

  private readChiefGrant(): { token: string; uuid: string; epoch: number } | null {
    const grantPath = path.join(this.homeDir, "chief-grant.json");
    try {
      const info = lstatSync(grantPath);
      if (!info.isFile()) return null;
      if ((info.mode & 0o077) !== 0) return null;
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid !== null && info.uid !== uid) return null;
      const parsed: unknown = JSON.parse(readFileSync(grantPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      const token = typeof record.token === "string" ? record.token.trim() : "";
      const uuid = typeof record.uuid === "string" ? record.uuid.trim() : "";
      const epoch =
        typeof record.epoch === "number" && Number.isInteger(record.epoch) && record.epoch > 0
          ? record.epoch
          : 0;
      if (!token || !uuid || !epoch) return null;
      return { token, uuid, epoch };
    } catch {
      return null;
    }
  }

  private chiefAuthorityHeaders(authority?: ChiefAuthority): Record<string, string> | null {
    const bearer = this.cpToken?.trim() ?? "";
    if (!authority || !bearer || !bearer.startsWith("sk_machine_")) return null;
    const uuid = typeof authority.uuid === "string" ? authority.uuid.trim() : "";
    const epoch =
      typeof authority.epoch === "number" && Number.isInteger(authority.epoch) && authority.epoch > 0
        ? authority.epoch
        : 0;
    const localUuid = this.activeButlerUuid.trim();
    const localEpoch = this.butlerEpoch;
    if (!uuid || !localUuid || uuid.toLowerCase() !== localUuid.toLowerCase()) return null;
    if (!epoch || !Number.isInteger(localEpoch) || localEpoch <= 0 || epoch !== localEpoch) return null;
    const grant = this.readChiefGrant();
    if (!grant) return null;
    if (grant.uuid.toLowerCase() !== localUuid.toLowerCase() || grant.epoch !== epoch) return null;
    return {
      "X-Megrez-Chief-Grant": grant.token,
      "X-Megrez-Chief-UUID": localUuid,
      "X-Megrez-Chief-Epoch": String(epoch),
    };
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
    authority?: ChiefAuthority,
  ): Promise<{ ok: boolean; rev?: number; entry?: ControlPlaneMemoryEntry | null; changes?: number; reason?: string }> {
    if (!this.cpUrl || !this.cpToken) {
      return { ok: false, reason: "Control Plane not configured" };
    }
    const chiefHeaders = this.chiefAuthorityHeaders(authority);
    if (!chiefHeaders) {
      return { ok: false, reason: "Valid chief authority is required for global memory mutation" };
    }
    const res = await fetch(`${this.cpUrl}/v1/memory/mutate`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
        ...chiefHeaders,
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
    authority?: ChiefAuthority,
  ): Promise<{ ok: boolean; rev?: number; proposal?: ControlPlaneMemoryProposal; reason?: string }> {
    if (!this.cpUrl || !this.cpToken) {
      return { ok: false, reason: "Control Plane not configured" };
    }
    const chiefHeaders = this.chiefAuthorityHeaders(authority);
    if (!chiefHeaders) {
      return { ok: false, reason: "Valid chief authority is required for proposal review" };
    }
    const res = await fetch(`${this.cpUrl}/v1/memory/proposals/${encodeURIComponent(id)}/${decision}`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
        ...chiefHeaders,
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
    authority?: ChiefAuthority,
  ): Promise<Record<string, unknown>> {
    const parsed = parseBotAddress(address, this.hostId);
    if (!parsed.botId || !parsed.hostId) {
      throw new Error("Remote bot memory requires a canonical bot@host address");
    }
    if (!this.cpUrl || !this.cpToken) {
      throw new Error("Control Plane not configured; remote bot memory requires the Control Plane API");
    }
    const chiefHeaders = this.chiefAuthorityHeaders(authority);
    if (!chiefHeaders) {
      throw new Error("Valid chief authority is required for cross-bot memory access");
    }
    const bodyPayload: Record<string, unknown> = { ...payload };
    for (const key of ["bot_id", "botId", "bot_uuid", "botUuid", "address", "canonical", "host_id"]) {
      delete bodyPayload[key];
    }
    const res = await fetch(`${this.cpUrl}/v1/bots/${encodeURIComponent(parsed.canonical)}/memory`, {
      method: op === "inspect" ? "GET" : "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cpToken}`,
        ...chiefHeaders,
      },
      ...(op === "mutate" ? { body: JSON.stringify(bodyPayload) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.ok === false) {
      throw new Error(String(data.error || data.reason || `HTTP ${res.status}`));
    }
    return data;
  }

  private async processMailboxItem(item: {
    id: string;
    targetBot: string;
    kind: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (!this.cpUrl || !this.cpToken) return;
    const payload = { ...item.payload };
    if (!payload.bot_id && item.targetBot) payload.bot_id = item.targetBot;
    const isRoomTurn = item.kind === "room_turn";
    const isHcEvent = item.kind === "hc_event" || payload.kind === "hc_event";
    if (isRoomTurn) {
      const roomId = typeof payload.room_id === "string" ? payload.room_id.trim() : "";
      if (!roomId) return;
      const room = await this.getRoom(roomId).catch(() => null);
      const member = `${item.targetBot}@${this.hostId}`.toLowerCase();
      if (!room || !room.members.some((m) => m.toLowerCase() === member)) return;
    }
    const rpcMethod = isRoomTurn ? "peer.room_turn" : isHcEvent ? "peer.hc_event" : "peer.send_message";
    const result = (await this.handleIncomingPeerRpc(rpcMethod, payload)) as {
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
        room_id: isRoomTurn && typeof payload.room_id === "string" ? payload.room_id : undefined,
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
    await this.workRelay.stop();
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
      ips: this.port > 0 ? collectPrivateIPv4s() : [],
      control_socket: this.ctx.control?.socketPath ?? null,
      pid: process.pid,
      bots: this.getLocalBotSummaries(),
      rooms: [],
      updated_at: Date.now(),
    };
  }

  async discoverPeers(_opts?: { force?: boolean }): Promise<DiscoveredPeer[]> {
    if (!this.cpUrl || !this.cpToken) {
      throw new PeerRpcRemoteError("Control Plane not configured; the host directory is authoritative on Control Plane");
    }
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${this.cpUrl}/v1/fleet`, {
        headers: { authorization: `Bearer ${this.cpToken}` },
        signal: AbortSignal.timeout(3_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PeerRpcRemoteError(`Control Plane directory request failed: ${msg}`);
    }
    if (!res.ok) {
      throw new PeerRpcRemoteError(`Control Plane directory request failed (HTTP ${res.status})`);
    }
    const snap = (await res.json()) as {
      hosts?: Array<{
        hostId: string;
        online?: boolean;
        ips?: string[];
        tcpAddr?: string | null;
        port?: number;
        bots?: HostBotSummary[];
        lastSeenAt?: number;
      }>;
      rooms?: Array<{
        id: string;
        name: string;
        members: string[];
        steward: string | null;
        anchorHost?: string;
        anchor_host?: string;
      }>;
    };
    const rooms = (snap.rooms ?? []).map((room) => ({
      id: room.id,
      name: room.name,
      members: Array.isArray(room.members) ? room.members : [],
      steward: room.steward ?? null,
      anchorHost: room.anchorHost ?? room.anchor_host ?? "control-plane",
    }));
    const peers: DiscoveredPeer[] = [];
    for (const h of snap.hosts ?? []) {
      if (!h.hostId) continue;
      const preferredIp = h.tcpAddr ? h.tcpAddr.split(":")[0] : null;
      const ips = Array.from(new Set([...(preferredIp ? [preferredIp] : []), ...(h.ips ?? [])]));
      peers.push({
        hostId: h.hostId.toLowerCase(),
        hcName: h.hostId.toLowerCase(),
        state: h.online ? "connected" : "offline",
        ips,
        port: Number(h.port || DEFAULT_HERDR_BRIDGE_PORT),
        controlSocket: null,
        bots: Array.isArray(h.bots) ? h.bots : [],
        rooms,
        updatedAt: Number(h.lastSeenAt || 0),
      });
    }
    return peers;
  }

  async callPeerRpc<T = Record<string, unknown>>(
    targetHost: string,
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 120_000,
  ): Promise<T> {
    const cleanHost = String(targetHost || "").trim().toLowerCase();
    if (!cleanHost || cleanHost === "local" || cleanHost === this.hostId) {
      return (await this.handleIncomingPeerRpc(method, this.bindLocalPeerUuid(method, params))) as T;
    }
    let kind: "message" | "hc_event";
    if (method === "peer.send_message") kind = "message";
    else if (method === "peer.hc_event") kind = "hc_event";
    else throw new PeerDispatchRejectedError(`Remote peer RPC "${method}" is not permitted`);
    if (!this.cpUrl || !this.cpToken) {
      throw new PeerDispatchRejectedError("Control Plane not configured; remote peer dispatch unavailable");
    }
    const targetBot = String(params.bot_id ?? "").trim();
    if (!targetBot) throw new PeerDispatchRejectedError("target_bot is required");
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${this.cpUrl}/v1/peer/dispatch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cpToken}`,
        },
        body: JSON.stringify({
          target_host: cleanHost,
          target_bot: targetBot,
          kind,
          payload: params,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new PeerDispatchUnknownError("Control Plane dispatch timed out; outcome unknown and not retried");
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new PeerDispatchUnknownError(`Control Plane dispatch failed; outcome unknown and not retried: ${msg}`);
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 200) {
      if (!data || data.ok !== true || data.queued === true || !Object.prototype.hasOwnProperty.call(data, "result")) {
        throw new PeerDispatchUnknownError("Control Plane returned malformed dispatch success; outcome unknown and not retried");
      }
      return data.result as T;
    }
    if (res.status === 202) {
      const id = data && typeof data.id === "string" ? data.id.trim() : "";
      if (!data || data.ok !== true || data.queued !== true || !id) {
        throw new PeerDispatchUnknownError("Control Plane returned malformed mailbox receipt; outcome unknown and not retried");
      }
      throw new PeerDispatchQueuedError(id);
    }
    const reason =
      data && typeof data.error === "string"
        ? data.error
        : data && typeof data.reason === "string"
          ? data.reason
          : `HTTP ${res.status}`;
    if (res.status === 408 || res.status === 504 || (data && data.result_unknown === true)) {
      throw new PeerDispatchUnknownError(`Control Plane dispatch outcome unknown; not retried: ${reason}`);
    }
    throw new PeerDispatchRejectedError(reason, res.status);
  }

  private bindLocalPeerUuid(method: string, params: Record<string, unknown>): Record<string, unknown> {
    if (method !== "peer.send_message" && method !== "peer.hc_event") return params;
    const existing = typeof params.bot_uuid === "string" ? params.bot_uuid.trim() : "";
    if (existing) return params;
    const bot = this.resolvePeerBot(String(params.bot_id ?? "").trim());
    const uuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!uuid) throw new Error(`Bot "${bot.id}" has no UUID on host "${this.hostId}"`);
    return { ...params, bot_id: bot.id, bot_uuid: uuid };
  }

  private resolvePeerBot(botId: string) {
    const raw = botId.trim();
    const team = this.ctx.team;
    if (!raw) {
      const fallback = team?.getDefaultBot();
      if (!fallback) throw new Error(`No bot specified and no default bot on host "${this.hostId}"`);
      return fallback;
    }
    const bots = team?.listBots() ?? [];
    const lower = raw.toLowerCase();
    const exactId = bots.find((b) => b.id === raw || b.id.toLowerCase() === lower);
    if (exactId) return exactId;
    const exactUuid = bots.find((b) => b.uuid && b.uuid.trim().toLowerCase() === lower);
    if (exactUuid) return exactUuid;
    const matches = bots.filter(
      (b) => b.name.toLowerCase() === lower || b.aliases?.some((a) => a.toLowerCase() === lower),
    );
    if (matches.length === 0) throw new Error(`Bot "${botId}" not found on host "${this.hostId}"`);
    if (matches.length > 1) throw new Error(`Bot reference "${botId}" is ambiguous on host "${this.hostId}"`);
    return matches[0]!;
  }

  private assertBotUuid(bot: { id: string; uuid?: string }, params: Record<string, unknown>): void {
    const provided = typeof params.bot_uuid === "string" ? params.bot_uuid.trim() : "";
    const actual = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!provided || !actual || provided.toLowerCase() !== actual.toLowerCase()) {
      throw new Error(`Bot UUID mismatch for "${bot.id}@${this.hostId}"`);
    }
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
        const room = await this.getRoom(roomId);
        const member = `${bot.id}@${this.hostId}`.toLowerCase();
        if (!room || !room.members.some((m) => m.toLowerCase() === member)) {
          throw new Error(`Bot "${bot.id}@${this.hostId}" is not a member of room "${roomId}"`);
        }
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
            isOwner: false,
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

      case "peer.send_message": {
        const forbidden = [
          "goal",
          "owner_quote",
          "acceptance_criteria",
          "constraints",
          "verify",
          "delegation_depth",
          "verify_mode",
          "inject_as_system_reminder",
          "system_reminder_source",
        ];
        const carried = forbidden.find((key) => Object.prototype.hasOwnProperty.call(params, key));
        if (carried) {
          throw new Error(`peer.send_message is a plain message and does not accept "${carried}"`);
        }
        const botId = String(params.bot_id ?? "").trim();
        const from = String(params.from ?? "peer").trim();
        const text = String(params.text ?? "").trim();
        if (!botId) throw new Error("peer.send_message requires an explicit bot_id");
        if (!text) throw new Error("Message text is required");
        const bot = this.resolvePeerBot(botId);
        this.assertBotUuid(bot, params);
        const dmKey = `dm:${bot.id}`;
        const res = await this.ctx.lifeline.sendTurn({
          lifelineKey: dmKey,
          bot,
          isMainBot: this.ctx.team?.isMainBot(bot.id),
          isGroup: false,
          platform: "federation",
          channelId: dmKey,
          userId: from,
          userName: from,
          isOwner: false,
          triggerSource: "peer",
          input: `[Cross-host message from ${from}]\n${text}`,
          extraPromptSection: this.ctx.team?.getExtraPromptForBot(bot.id),
          disabledTools: this.ctx.team?.getDisabledToolsForBot(bot.id),
          preTurnNotices: this.ctx.team?.consumePendingNotesForBot(bot.id),
        });
        return {
          ok: !res.error,
          bot_id: bot.id,
          bot_name: bot.name,
          host_id: this.hostId,
          text: (res.text ?? "").trim(),
          error: res.error ?? null,
        };
      }

      case "peer.memory_inspect": {
        const botId = String(params.bot_id ?? "").trim();
        if (!botId) throw new Error("peer.memory_inspect requires an explicit bot_id");
        const bot = this.resolvePeerBot(botId);
        this.assertBotUuid(bot, params);
        const data = this.ctx.megrezMemory?.inspectBotLocalMemory(bot.id) ?? { resident: [], topics: [] };
        return { ok: true, bot_id: bot.id, host_id: this.hostId, memory: data };
      }

      case "peer.memory_mutate": {
        const botId = String(params.bot_id ?? "").trim();
        if (!botId) throw new Error("peer.memory_mutate requires an explicit bot_id");
        const bot = this.resolvePeerBot(botId);
        this.assertBotUuid(bot, params);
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
        if (!botId) throw new Error("peer.hc_event requires an explicit bot_id");
        const bot = this.resolvePeerBot(botId);
        this.assertBotUuid(bot, params);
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
            isOwner: false,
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
    } catch (err) {
      if (err instanceof PeerDispatchQueuedError) return true;
      return false;
    }
  }

  // ── Federated Group Rooms (Control Plane authoritative) ──

  private cpRoomBase(): { url: string; token: string } {
    if (!this.cpUrl || !this.cpToken) {
      throw new Error("Control Plane not configured; federated rooms are authoritative on Control Plane");
    }
    return { url: this.cpUrl, token: this.cpToken };
  }

  private async cpRoomRequest<T = Record<string, unknown>>(
    method: string,
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const { url, token } = this.cpRoomBase();
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${url}${pathname}`, {
        method,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          authorization: `Bearer ${token}`,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Control Plane room request ${method} ${pathname} failed: ${msg}`);
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || data.ok === false) {
      throw new Error(String(data.error || data.reason || `Control Plane room request failed (HTTP ${res.status})`));
    }
    return data as T;
  }

  async listLocalRooms(): Promise<FederatedRoomRecord[]> {
    const data = await this.cpRoomRequest<{ rooms?: FederatedRoomRecord[] }>("GET", "/v1/rooms");
    return Array.isArray(data.rooms) ? data.rooms : [];
  }

  async getRoom(roomId: string): Promise<FederatedRoomRecord | null> {
    const rooms = await this.listLocalRooms();
    return rooms.find((room) => room.id === roomId) ?? null;
  }

  async createRoom(opts: Record<string, unknown>): Promise<FederatedRoomRecord> {
    const settings = roomSettings(opts, undefined, this.hostId);
    const data = await this.cpRoomRequest<{ room?: FederatedRoomRecord }>("POST", "/v1/rooms", settings);
    if (!data.room) throw new Error("Control Plane did not return the created room");
    this.emitRoomEvent("room.updated", { room: data.room });
    return data.room;
  }

  async updateRoom(roomId: string, patch: Record<string, unknown>): Promise<FederatedRoomRecord> {
    const existing = await this.getRoom(roomId);
    if (!existing) throw new Error("Room not found: " + roomId);
    const settings = roomSettings(patch, existing, this.hostId);
    const data = await this.cpRoomRequest<{ room?: FederatedRoomRecord }>(
      "PATCH",
      `/v1/rooms/${encodeURIComponent(roomId)}`,
      settings,
    );
    if (!data.room) throw new Error("Control Plane did not return the updated room");
    this.emitRoomEvent("room.updated", { room: data.room });
    return data.room;
  }

  async deleteRoom(roomId: string): Promise<boolean> {
    const data = await this.cpRoomRequest<{ deleted?: boolean }>("DELETE", `/v1/rooms/${encodeURIComponent(roomId)}`);
    const deleted = Boolean(data.deleted);
    if (deleted) this.emitRoomEvent("room.deleted", { room_id: roomId });
    return deleted;
  }

  async listRoomMessages(roomId: string, limit = 80): Promise<FederatedRoomMessage[]> {
    const data = await this.cpRoomRequest<{ messages?: FederatedRoomMessage[] }>(
      "GET",
      `/v1/rooms/${encodeURIComponent(roomId)}/messages?limit=${Math.max(1, Math.min(500, limit))}`,
    );
    return Array.isArray(data.messages) ? data.messages : [];
  }

  async postToRoom(
    roomId: string,
    opts: { text: string; sender?: string; senderName?: string; targets?: string[]; wait?: boolean },
  ): Promise<{
    userMessage: FederatedRoomMessage;
    dispatched: string[];
    queued?: string[];
    replies?: FederatedRoomMessage[];
  }> {
    const text = String(opts.text ?? "").trim();
    if (!text) throw new Error("Message text is required");
    const data = await this.cpRoomRequest<{
      userMessage: FederatedRoomMessage;
      dispatched?: string[];
      queued?: string[];
      replies?: FederatedRoomMessage[];
    }>("POST", `/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      text,
      ...(opts.sender ? { sender: opts.sender } : {}),
      ...(opts.senderName ? { sender_name: opts.senderName } : {}),
      ...(opts.targets?.length ? { targets: opts.targets } : {}),
      wait: Boolean(opts.wait),
    });
    this.emitRoomEvent("room.message", { room_id: roomId, message: data.userMessage });
    for (const reply of data.replies ?? []) {
      this.emitRoomEvent("room.message", { room_id: roomId, message: reply });
    }
    return {
      userMessage: data.userMessage,
      dispatched: Array.isArray(data.dispatched) ? data.dispatched : [],
      ...(Array.isArray(data.queued) ? { queued: data.queued } : {}),
      ...(data.replies ? { replies: data.replies } : {}),
    };
  }

  private async registerFederationTools(): Promise<void> {
    const tools = this.ctx.agentTools;

    await tools.registerTool<Record<string, never>>(
      {
        name: "federation_list_bots",
        capability: "team-collab",
        description:
          "List all autonomous Bots across this machine and the Control Plane trusted peer directory (address format: bot@host).",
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

    await tools.registerTool<{ to: string; message: string }>(
      {
        name: "federation_send",
        capability: "team-collab",
        description:
          "Send a plain message or question to an autonomous Bot on another trusted host using `bot@host` addressing and receive its reply or offline receipt.",
        exposure: "direct",
        defaultActive: false,
        promptSnippet: "Send a plain cross-host message to another autonomous bot (`bot@host`).",
        parameters: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: "Target bot address in `bot@host` format (e.g. `worker@host-b`).",
            },
            message: {
              type: "string",
              description: "Plain message text to deliver.",
            },
          },
          required: ["to", "message"],
        },
        execute: async (args, tctx) => {
          const target = parseBotAddress(args.to, this.hostId);
          if (!target.botId) return `Error reaching ${args.to}: target bot is required`;
          const callerBotId = tctx.botId?.trim();
          if (!callerBotId) return `Error reaching ${target.canonical}: caller bot is required`;
          const from = `${callerBotId}@${this.hostId}`;
          const rpcPayload = {
            bot_id: target.botId,
            from,
            text: args.message,
          };
          try {
            const reply = await this.callPeerRpc<{ text?: string; error?: string }>(
              target.hostId,
              "peer.send_message",
              rpcPayload,
            );
            if (reply.error) return `Error from ${target.canonical}: ${reply.error}`;
            return `[Reply from ${target.canonical}]\n${reply.text ?? "(no output)"}`;
          } catch (err) {
            if (err instanceof PeerDispatchQueuedError) {
              return `[Queued in mailbox ${err.id} for ${target.canonical}] Host "${target.hostId}" is offline; your message has been persisted and will auto-deliver when it reconnects.`;
            }
            const msg = err instanceof Error ? err.message : String(err);
            if (err instanceof PeerDispatchUnknownError) {
              return `Result unknown for ${target.canonical}: ${msg}`;
            }
            return `Error from ${target.canonical}: ${msg}`;
          }
        },
      },
      this.ctx,
    );
  }
}
