import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  botStatusSignature,
  deriveAttentionSeverity,
  derivePrimaryState,
  normalizeBotDetailedStatus,
  normalizeBotExecutionSubstate,
  type BotDetailedStatus,
} from "./bot-status.js";
import { expandHomePath, resolveMegrezHome } from "./config.js";
import { ControlPlaneMemoryStore, type MutateSharedMemoryInput } from "./control-plane-memory.js";
import {
  DEFAULT_HERDR_BRIDGE_PORT,
  parseBotAddress,
  type HostBotSummary,
  type FederatedRoomMessage,
  type FederatedRoomRecord,
} from "./federation.js";
import { Logger } from "./runtime.js";
import { roomMessageEvent } from "./rooms/events.js";
import * as roomStore from "./rooms/control-store.js";
import { resolveRoomTargets } from "./rooms/routing.js";
import { GroupMemory } from "./group-memory/store.js";
import { ensureStewardColumn, roomSettings, updateRoom } from "./rooms/settings.js";
import { dispatchControlRoom } from "./rooms/control-delivery.js";
import { WorkMailbox } from "./work/mailbox.js";
import { parseWorkEvent, parseWorkReplyRequest, type WorkEvent, type WorkReplyRequest } from "./work/protocol.js";

const logger = new Logger("megrez:control-plane");

export const DEFAULT_CONTROL_PLANE_HTTP_PORT = 7880;
export const DEFAULT_CONTROL_PLANE_TCP_PORT = DEFAULT_HERDR_BRIDGE_PORT;
const HOST_ONLINE_TTL_MS = 65_000;

export interface ControlPlaneOptions {
  homeDir?: string;
  dbFile?: string | false;
  httpBind?: string;
  httpPort?: number;
  tcpBind?: string;
  tcpPort?: number | false;
  advertiseHost?: string;
  /** Override host online TTL in ms (default: 65000). */
  hostOnlineTtlMs?: number;
}

export interface ActiveButler {
  address: string;
  uuid: string;
  epoch: number;
}

export interface RegisteredHostRecord {
  hostId: string;
  hostname: string;
  ips: string[];
  preferredIp: string | null;
  port: number;
  apiToken: string;
  bots: HostBotSummary[];
  schedules: Array<Record<string, unknown>>;
  version: string | null;
  lastSeenAt: number;
  online: boolean;
}

export interface MailboxEntry {
  id: string;
  targetHost: string;
  targetBot: string;
  kind: "room_turn" | "peer_send";
  payload: Record<string, unknown>;
  status: "pending" | "delivered" | "acked";
  createdAt: number;
  deliveredAt: number | null;
}

type PeerDispatchKind = "message" | "hc_event";

interface PreparedPeerDispatch {
  targetHost: string;
  targetBotId: string;
  host: RegisteredHostRecord;
  rpcMethod: "peer.send_message" | "peer.hc_event";
  params: Record<string, unknown>;
  mailboxPayload: Record<string, unknown>;
}

interface TcpClient {
  socket: net.Socket;
  authed: boolean;
  owner: boolean;
  roomId: string | null;
}

function tokenEquals(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function ensureOwnerToken(homeDir?: string): string {
  const dir = homeDir ? path.resolve(expandHomePath(homeDir)) : resolveMegrezHome();
  const tokenPath = path.join(dir, "owner-token");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 24) return existing;
  }
  const token = `sk_owner_${randomBytes(32).toString("hex")}`;
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // ignore
  }
  return token;
}


function pickPreferredIp(ips: string[], fallbackIp?: string | null): string | null {
  const list = ips.filter((ip) => typeof ip === "string" && ip && ip !== "127.0.0.1");
  const preferredPrefix = process.env.MEGREZ_PREFERRED_SUBNET?.trim();
  if (preferredPrefix) {
    const preferred = list.find((ip) => ip.startsWith(preferredPrefix));
    if (preferred) return preferred;
  }
  const lan = list.find((ip) => ip.startsWith("192.168.") || ip.startsWith("10."));
  if (lan) return lan;
  const ts = list.find((ip) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip));
  if (ts) return ts;
  return list[0] ?? (fallbackIp || null);
}

function callHostTcpRpc<T = Record<string, unknown>>(opts: {
  host: string;
  port: number;
  token: string;
  method: string;
  params?: Record<string, unknown>;
  botId?: string;
  timeoutMs?: number;
}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  return new Promise<T>((resolve, reject) => {
    const socket = net.createConnection({ host: opts.host, port: opts.port });
    let buf = "";
    let authed = false;
    let settled = false;
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val as T);
    };
    const timer = setTimeout(
      () => finish(new HostRpcCallError("timeout", `RPC ${opts.method} timeout on ${opts.host}:${opts.port}`)),
      timeoutMs,
    );
    socket.once("error", (err) => finish(new HostRpcCallError("transport", err.message)));
    socket.once("close", () => {
      if (!settled) finish(new HostRpcCallError("transport", `Socket closed before ${opts.method} response`));
    });
    socket.once("connect", () => {
      const hello: Record<string, unknown> = { token: opts.token };
      if (opts.botId) hello.bot_id = opts.botId;
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.hello", params: hello })}\n`);
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !authed) {
          if (msg.error) return finish(new HostRpcCallError("rejected", msg.error.message || "auth.hello rejected"));
          authed = true;
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: opts.method, params: opts.params ?? {} })}\n`,
          );
        } else if (msg.id === 2) {
          if (msg.error) return finish(new HostRpcCallError("rejected", msg.error.message || `${opts.method} failed`));
          return finish(null, msg.result as T);
        }
      }
    });
  });
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

class ControlPlaneHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

class HostRpcCallError extends Error {
  readonly kind: "timeout" | "transport" | "rejected";
  constructor(kind: "timeout" | "transport" | "rejected", message: string) {
    super(message);
    this.kind = kind;
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


/**
 * Ultra-thin Cloud Control Plane (`megrez-control-plane`).
 * Designed to run 24/7 on a lightweight high-bandwidth VPS (e.g. 2c2g `control-plane`)
 * using <40MB RAM while autonomous Megrez hosts run their own Bots locally.
 */
export class MegrezControlPlane {
  readonly homeDir: string;
  ownerToken: string;
  readonly httpBind: string;
  readonly httpPort: number;
  readonly tcpBind: string;
  readonly tcpPort: number;
  readonly advertiseHost: string;

  private readonly db: DatabaseSync;
  readonly groupMemory: GroupMemory;
  readonly memoryStore: ControlPlaneMemoryStore;
  readonly workMailbox: WorkMailbox;
  private readonly hostOnlineTtlMs: number;
  private httpServer: http.Server | null = null;
  private tcpServer: net.Server | null = null;
  private tcpClients = new Set<TcpClient>();
  private sseClients = new Set<http.ServerResponse>();
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private readonly hostExpiryTimers = new Map<string, NodeJS.Timeout>();
  private startedAt = Date.now();
  private stopped = false;

  constructor(opts: ControlPlaneOptions = {}) {
    this.homeDir = opts.homeDir ? path.resolve(expandHomePath(opts.homeDir)) : resolveMegrezHome();
    this.ownerToken = ensureOwnerToken(this.homeDir);
    this.httpBind = opts.httpBind || "127.0.0.1";
    this.httpPort = Number(opts.httpPort ?? DEFAULT_CONTROL_PLANE_HTTP_PORT);
    this.tcpBind = opts.tcpBind || this.httpBind;
    this.tcpPort = opts.tcpPort === false ? 0 : Number(opts.tcpPort ?? DEFAULT_CONTROL_PLANE_TCP_PORT);
    this.advertiseHost = opts.advertiseHost || (this.tcpBind === "0.0.0.0" ? "127.0.0.1" : this.tcpBind);
    this.hostOnlineTtlMs = Math.max(100, Number(opts.hostOnlineTtlMs ?? HOST_ONLINE_TTL_MS));

    const dbPath =
      opts.dbFile === false
        ? ":memory:"
        : opts.dbFile
          ? path.resolve(expandHomePath(opts.dbFile))
          : path.join(this.homeDir, "control-plane.sqlite");
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    this.groupMemory = new GroupMemory(this.db);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cp_hosts (
        host_id TEXT PRIMARY KEY,
        hostname TEXT NOT NULL,
        ips_json TEXT NOT NULL,
        port INTEGER NOT NULL,
        api_token TEXT NOT NULL,
        bots_json TEXT NOT NULL,
        schedules_json TEXT NOT NULL DEFAULT '[]',
        version TEXT,
        last_seen_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cp_rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        members_json TEXT NOT NULL,
        steward TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cp_room_messages (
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
      CREATE INDEX IF NOT EXISTS idx_cp_room_msgs_room_seq ON cp_room_messages(room_id, seq);
      CREATE TABLE IF NOT EXISTS cp_mailbox (
        id TEXT PRIMARY KEY,
        target_host TEXT NOT NULL,
        target_bot TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cp_mailbox_target ON cp_mailbox(target_host, status, created_at);
      CREATE TABLE IF NOT EXISTS cp_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cp_machines (
        host_id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS cp_owner_bindings (
        platform TEXT NOT NULL,
        account_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        bound_at INTEGER NOT NULL,
        PRIMARY KEY (platform, account_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS cp_chief_grants (
        uuid TEXT PRIMARY KEY,
        epoch INTEGER NOT NULL,
        host_id TEXT NOT NULL,
        grant_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    ensureStewardColumn(this.db, "cp_rooms");
    this.memoryStore = new ControlPlaneMemoryStore(this.db);
    this.workMailbox = new WorkMailbox(this.db);
    this.reconcileButlerAppointment();
  }

  private readButlerEpoch(): number {
    const epochRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'butler_epoch'").get() as
      | { value?: string }
      | undefined;
    const epoch = Number(epochRow?.value || 0);
    return Number.isInteger(epoch) && epoch > 0 ? epoch : 0;
  }

  private resolveRegisteredBot(
    targetHost: string,
    targetBot: string,
  ): { host: RegisteredHostRecord; botId: string; address: string; uuid: string } | { error: string } {
    const hostId = targetHost.trim().toLowerCase();
    const botRef = targetBot.trim();
    if (!hostId) return { error: "target_host is required" };
    if (!botRef) return { error: "target_bot is required" };
    if (botRef.includes("@")) return { error: `Invalid target_bot "${botRef}"` };
    const host = this.getHost(hostId);
    if (!host || this.isMachineRevoked(hostId)) {
      return { error: `Unknown target host "${hostId}"` };
    }
    const wanted = botRef.toLowerCase();
    const matches = host.bots.filter((b) => {
      const id = String(b.id ?? "").trim().toLowerCase();
      if (id !== wanted) return false;
      const normalized = this.normalizeBotSummary(b, host.hostId, host.online);
      const parsed = parseBotAddress(normalized.address, host.hostId);
      return parsed.hostId === hostId && parsed.botId === wanted;
    });
    if (matches.length === 0) return { error: `Unknown target bot "${botRef}@${hostId}"` };
    if (matches.length > 1) return { error: `Ambiguous target bot "${botRef}@${hostId}"` };
    const bot = matches[0];
    if (!bot) return { error: `Unknown target bot "${botRef}@${hostId}"` };
    const uuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!uuid) return { error: `Target bot "${botRef}@${hostId}" has no registered UUID` };
    const normalized = this.normalizeBotSummary(bot, host.hostId, host.online);
    return { host, botId: String(bot.id), address: normalized.address, uuid };
  }

  private resolveWorkEndpoint(
    hostId: string,
    botId: string,
    uuid: string,
  ): { ok: true; private: boolean | undefined } | { ok: false; status: number; error: string } {
    const host = hostId.trim().toLowerCase();
    const bot = botId.trim();
    const expectedUuid = uuid.trim();
    if (!host || !bot || !expectedUuid) {
      return { ok: false, status: 400, error: "WorkEvent requires host, bot id and uuid" };
    }
    if (this.isMachineRevoked(host) || this.workMailbox.isHostRevoked(host)) {
      return { ok: false, status: 403, error: "Host " + host + " has been revoked" };
    }
    const resolved = this.resolveRegisteredBot(host, bot);
    if ("error" in resolved) {
      return { ok: false, status: resolved.error.startsWith("Ambiguous") ? 409 : 404, error: resolved.error };
    }
    if (resolved.botId !== bot) {
      return { ok: false, status: 409, error: "Bot id mismatch for " + bot + "@" + host };
    }
    if (resolved.uuid !== expectedUuid) {
      return { ok: false, status: 409, error: "Bot UUID mismatch for " + bot + "@" + host };
    }
    const botEntry = resolved.host.bots.find(
      (b) => String(b.id ?? "").trim().toLowerCase() === resolved.botId.trim().toLowerCase(),
    );
    if (!botEntry) {
      return { ok: false, status: 404, error: "Unknown target bot " + bot + "@" + host };
    }
    return { ok: true, private: botEntry.private };
  }

  private currentWorkHost(
    req: http.IncomingMessage,
    auth: { role: "owner" } | { role: "machine"; hostId: string },
  ): { ok: true; hostId: string } | { ok: false; status: number; error: string } {
    const currentAuth = this.authenticateRequest(req);
    if (!currentAuth) return { ok: false, status: 401, error: "Unauthorized" };
    if (currentAuth.role === "revoked") {
      return { ok: false, status: 403, error: "Machine " + currentAuth.hostId + " key has been revoked" };
    }
    if (currentAuth.role !== "machine") {
      return { ok: false, status: 403, error: "Machine credential required" };
    }
    if (auth.role !== "machine" || auth.hostId.toLowerCase() !== currentAuth.hostId.toLowerCase()) {
      return { ok: false, status: 403, error: "Machine credential required" };
    }
    const hostId = currentAuth.hostId.trim().toLowerCase();
    if (this.isMachineRevoked(hostId) || this.workMailbox.isHostRevoked(hostId)) {
      return { ok: false, status: 403, error: "Host " + hostId + " has been revoked" };
    }
    return { ok: true, hostId };
  }

  getActiveButler(): ActiveButler | null {
    const addrRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'active_butler'").get() as
      | { value?: string }
      | undefined;
    const uuidRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'butler_uuid'").get() as
      | { value?: string }
      | undefined;
    const rawAddress = addrRow?.value?.trim() || "";
    const uuid = uuidRow?.value?.trim() || "";
    const epoch = this.readButlerEpoch();
    if (!rawAddress || !uuid || epoch <= 0) return null;
    const parsed = parseBotAddress(rawAddress, "");
    if (!parsed.botId || !parsed.hostId) return null;
    const resolved = this.resolveRegisteredBot(parsed.hostId, parsed.botId);
    if ("error" in resolved) return null;
    if (resolved.uuid !== uuid) return null;
    if (resolved.address.trim().toLowerCase() !== rawAddress.trim().toLowerCase()) return null;
    return { address: resolved.address, uuid, epoch };
  }

  private reconcileButlerAppointment(): void {
    const addrRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'active_butler'").get() as
      | { value?: string }
      | undefined;
    const rawAddress = addrRow?.value?.trim() || "";
    if (!rawAddress) return;
    const uuidRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'butler_uuid'").get() as
      | { value?: string }
      | undefined;
    const uuid = uuidRow?.value?.trim() || "";
    let invalid = !uuid || this.readButlerEpoch() <= 0;
    if (!invalid) {
      const parsed = parseBotAddress(rawAddress, "");
      if (!parsed.botId || !parsed.hostId) {
        invalid = true;
      } else {
        const resolved = this.resolveRegisteredBot(parsed.hostId, parsed.botId);
        if ("error" in resolved) invalid = true;
        else if (resolved.uuid !== uuid) invalid = true;
        else if (resolved.address.trim().toLowerCase() !== rawAddress.trim().toLowerCase()) invalid = true;
      }
    }
    if (!invalid) return;
    const clear = () => {
      this.db.prepare("DELETE FROM cp_meta WHERE key IN ('active_butler', 'butler_uuid')").run();
      this.db.prepare("DELETE FROM cp_chief_grants").run();
    };
    if (this.db.isTransaction) {
      clear();
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      clear();
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setActiveButler(address: string, uuid?: string): ActiveButler {
    const raw = address.trim();
    if (!raw || !raw.includes("@")) {
      throw new Error('Butler address must be canonical "<bot>@<host>" (e.g. chief@host-a)');
    }
    const parsed = parseBotAddress(raw, "");
    if (!parsed.botId || !parsed.hostId) {
      throw new Error('Butler address must be canonical "<bot>@<host>" (e.g. chief@host-a)');
    }
    const explicitUuid = typeof uuid === "string" ? uuid.trim() : "";
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const resolved = this.resolveRegisteredBot(parsed.hostId, parsed.botId);
      if ("error" in resolved) throw new Error(resolved.error);
      if (explicitUuid && explicitUuid !== resolved.uuid) {
        throw new Error(`Butler UUID does not match registered bot "${parsed.canonical}"`);
      }
      const nextEpoch = this.readButlerEpoch() + 1;
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('active_butler', ?, ?)")
        .run(resolved.address, now);
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('butler_uuid', ?, ?)")
        .run(resolved.uuid, now);
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('butler_epoch', ?, ?)")
        .run(String(nextEpoch), now);
      this.db.prepare("DELETE FROM cp_chief_grants").run();
      this.db.exec("COMMIT");
      return { address: resolved.address, uuid: resolved.uuid, epoch: nextEpoch };
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  enrollMachine(hostId: string): { hostId: string; machineToken: string; keyPrefix: string } {
    const clean = hostId.trim().toLowerCase();
    if (!clean || !/^[a-z0-9._-]+$/.test(clean)) {
      throw new Error(`Invalid host_id "${hostId}"`);
    }
    const machineToken = `sk_machine_${clean}_${randomBytes(24).toString("hex")}`;
    const keyHash = hashSecret(machineToken);
    const keyPrefix = machineToken.slice(0, 20);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cp_machines (host_id, key_hash, key_prefix, revoked, created_at, revoked_at)
         VALUES (?, ?, ?, 0, ?, NULL)
         ON CONFLICT(host_id) DO UPDATE SET
           key_hash = excluded.key_hash,
           key_prefix = excluded.key_prefix,
           revoked = 0,
           created_at = excluded.created_at,
           revoked_at = NULL`,
      )
      .run(clean, keyHash, keyPrefix, now);
    return { hostId: clean, machineToken, keyPrefix };
  }

  revokeMachine(hostId: string): boolean {
    const clean = hostId.trim().toLowerCase();
    if (!clean) throw new Error("host_id is required");
    const now = Date.now();
    let revoked = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingMachine = this.db
        .prepare("SELECT 1 AS ok FROM cp_machines WHERE host_id = ?")
        .get(clean) as { ok?: number } | undefined;
      const existingHost = this.db
        .prepare("SELECT 1 AS ok FROM cp_hosts WHERE host_id = ?")
        .get(clean) as { ok?: number } | undefined;
      const existed = existingMachine?.ok === 1 || existingHost?.ok === 1;
      const res = this.db
        .prepare("UPDATE cp_machines SET revoked = 1, revoked_at = ? WHERE host_id = ?")
        .run(now, clean);
      revoked = Number(res.changes ?? 0) > 0;
      this.db.prepare("DELETE FROM cp_hosts WHERE host_id = ?").run(clean);
      this.db.prepare("DELETE FROM cp_chief_grants WHERE host_id = ?").run(clean);
      if (existed) this.workMailbox.revokeHost(clean);
      this.reconcileButlerAppointment();
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
    this.cancelHostExpiry(clean);
    return revoked;
  }

  isMachineRevoked(hostId: string): boolean {
    const row = this.db
      .prepare("SELECT revoked FROM cp_machines WHERE host_id = ?")
      .get(hostId.trim().toLowerCase()) as { revoked?: number } | undefined;
    return row?.revoked === 1;
  }

  private normalizeOwnerBinding(
    body: Record<string, unknown>,
  ): { platform: string; accountId: string; userId: string } | null {
    if (
      typeof body.platform !== "string" ||
      typeof body.account_id !== "string" ||
      typeof body.user_id !== "string"
    ) {
      return null;
    }
    const platform = body.platform.trim().toLowerCase();
    const accountId = body.account_id.trim();
    const userId = body.user_id.trim();
    if (!platform || !accountId || !userId) return null;
    return { platform, accountId, userId };
  }

  private hasOwnerBinding(binding: { platform: string; accountId: string; userId: string }): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM cp_owner_bindings WHERE platform = ? AND account_id = ? AND user_id = ?")
      .get(binding.platform, binding.accountId, binding.userId) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  private issueChiefGrant(uuid: string, epoch: number): { uuid: string; epoch: number; token: string } | null {
    const current = this.getActiveButler();
    if (!current) return null;
    if (current.uuid !== uuid || current.epoch !== epoch) return null;
    const parsed = parseBotAddress(current.address, "");
    const hostId = parsed.hostId.toLowerCase();
    if (!hostId) return null;
    const token = `sk_chief_${randomBytes(32).toString("hex")}`;
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM cp_chief_grants").run();
      this.db
        .prepare(
          "INSERT INTO cp_chief_grants (uuid, epoch, host_id, grant_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(current.uuid, current.epoch, hostId, hashSecret(token), now);
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
    return { uuid: current.uuid, epoch: current.epoch, token };
  }

  private authorizeChiefWrite(
    req: http.IncomingMessage,
    auth: { role: "owner" } | { role: "machine"; hostId: string },
  ): { ok: true; actor: string } | { ok: false; status: number; error: string } {
    const currentAuth = this.authenticateRequest(req);
    if (!currentAuth) return { ok: false, status: 401, error: "Unauthorized" };
    if (currentAuth.role === "revoked") {
      return { ok: false, status: 403, error: `Machine "${currentAuth.hostId}" key has been revoked` };
    }
    const grantTokenHeader = req.headers["x-megrez-chief-grant"];
    const grantUuidHeader = req.headers["x-megrez-chief-uuid"];
    const grantEpochHeader = req.headers["x-megrez-chief-epoch"];
    const hasChiefHeaders =
      grantTokenHeader !== undefined || grantUuidHeader !== undefined || grantEpochHeader !== undefined;
    if (currentAuth.role === "owner") {
      if (hasChiefHeaders) {
        return { ok: false, status: 403, error: "Owner bearer cannot be combined with Chief grant headers" };
      }
      return { ok: true, actor: "owner" };
    }
    if (auth.role !== "machine" || auth.hostId.toLowerCase() !== currentAuth.hostId.toLowerCase()) {
      return { ok: false, status: 403, error: "Chief grant required" };
    }
    const grantToken = typeof grantTokenHeader === "string" ? grantTokenHeader.trim() : "";
    const grantUuid = typeof grantUuidHeader === "string" ? grantUuidHeader.trim() : "";
    const grantEpochRaw = typeof grantEpochHeader === "string" ? grantEpochHeader.trim() : "";
    if (!grantToken || !grantUuid || !/^[1-9]\d*$/.test(grantEpochRaw)) {
      return { ok: false, status: 403, error: "Chief grant is required" };
    }
    const grantEpoch = Number(grantEpochRaw);
    if (!Number.isSafeInteger(grantEpoch)) {
      return { ok: false, status: 403, error: "Chief grant epoch is invalid" };
    }
    if (this.isMachineRevoked(currentAuth.hostId)) {
      return { ok: false, status: 403, error: `Machine "${currentAuth.hostId}" key has been revoked` };
    }
    const chief = this.getActiveButler();
    if (!chief) return { ok: false, status: 403, error: "No active Chief appointment" };
    if (chief.uuid !== grantUuid || chief.epoch !== grantEpoch) {
      return { ok: false, status: 403, error: "Chief grant does not match the current appointment" };
    }
    const parsed = parseBotAddress(chief.address, "");
    const chiefHost = parsed.hostId.toLowerCase();
    if (!chiefHost || chiefHost !== currentAuth.hostId.toLowerCase()) {
      return { ok: false, status: 403, error: "Chief grant host does not match" };
    }
    const row = this.db
      .prepare("SELECT grant_hash FROM cp_chief_grants WHERE uuid = ? AND epoch = ? AND host_id = ?")
      .get(chief.uuid, chief.epoch, chiefHost) as { grant_hash?: string } | undefined;
    if (!row?.grant_hash || !tokenEquals(row.grant_hash, hashSecret(grantToken))) {
      return { ok: false, status: 403, error: "Chief grant is invalid" };
    }
    return { ok: true, actor: chief.address };
  }

  listEnrolledMachines(): Array<{
    hostId: string;
    keyPrefix: string;
    revoked: boolean;
    createdAt: number;
    revokedAt: number | null;
  }> {
    const rows = this.db
      .prepare("SELECT host_id, key_prefix, revoked, created_at, revoked_at FROM cp_machines ORDER BY host_id ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      hostId: String(r.host_id),
      keyPrefix: String(r.key_prefix),
      revoked: Number(r.revoked) === 1,
      createdAt: Number(r.created_at),
      revokedAt: r.revoked_at != null ? Number(r.revoked_at) : null,
    }));
  }

  rotateOwnerToken(): string {
    const next = `sk_owner_${randomBytes(32).toString("hex")}`;
    this.ownerToken = next;
    const ownerPath = path.join(this.homeDir, "owner-token");
    writeFileSync(ownerPath, `${next}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(ownerPath, 0o600);
    } catch {
      // ignore
    }
    return next;
  }

  async start(): Promise<{ httpAddr: string; tcpAddr: string | null }> {
    this.stopped = false;
    this.startedAt = Date.now();
    for (const host of this.listHosts()) {
      if (host.online) this.scheduleHostExpiry(host);
    }

    const httpSrv = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      httpSrv.once("error", reject);
      httpSrv.listen(this.httpPort, this.httpBind, () => {
        httpSrv.off("error", reject);
        resolve();
      });
    });
    this.httpServer = httpSrv;
    const hAddr = httpSrv.address();
    const resolvedHttpPort = typeof hAddr === "object" && hAddr ? hAddr.port : this.httpPort;

    let resolvedTcpAddr: string | null = null;
    if (this.tcpPort > 0) {
      const tcpSrv = net.createServer((socket) => this.handleTcpSocket(socket));
      await new Promise<void>((resolve, reject) => {
        tcpSrv.once("error", reject);
        tcpSrv.listen(this.tcpPort, this.tcpBind, () => {
          tcpSrv.off("error", reject);
          resolve();
        });
      });
      this.tcpServer = tcpSrv;
      const tAddr = tcpSrv.address();
      const tPort = typeof tAddr === "object" && tAddr ? tAddr.port : this.tcpPort;
      resolvedTcpAddr = `${this.advertiseHost}:${tPort}`;
      this.keepaliveTimer = setInterval(() => {
        const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "host.ping", params: { ts: Date.now() } })}\n`;
        for (const c of this.tcpClients) {
          if (c.authed && !c.socket.destroyed) {
            try {
              c.socket.write(frame);
            } catch {
              // ignore
            }
          }
        }
      }, 10_000);
      this.keepaliveTimer.unref?.();
    }

    logger.info(
      `Megrez Control Plane listening http://${this.httpBind}:${resolvedHttpPort}${resolvedTcpAddr ? ` tcp://${resolvedTcpAddr}` : ""}`,
    );
    return { httpAddr: `${this.httpBind}:${resolvedHttpPort}`, tcpAddr: resolvedTcpAddr };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.hostExpiryTimers.values()) clearTimeout(timer);
    this.hostExpiryTimers.clear();
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const c of this.tcpClients) {
      try {
        c.socket.destroy();
      } catch {
        // ignore
      }
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.tcpClients.clear();
    if (this.tcpServer) {
      const s = this.tcpServer;
      this.tcpServer = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (this.httpServer) {
      const s = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  // ── Host Registry ──

  recordHeartbeat(input: {
    hostId: string;
    hostname?: string;
    ips?: string[];
    port?: number;
    apiToken: string;
    bots?: HostBotSummary[];
    schedules?: Array<Record<string, unknown>>;
    version?: string | null;
    remoteIp?: string | null;
  }): { host: RegisteredHostRecord; mailbox: MailboxEntry[] } {
    const hostId = String(input.hostId || "").trim().toLowerCase();
    if (!hostId) throw new Error("host_id is required");
    const port =
      typeof input.port === "number" && Number.isFinite(input.port)
        ? input.port
        : DEFAULT_HERDR_BRIDGE_PORT;
    const remoteIpClean = input.remoteIp ? input.remoteIp.replace(/^::ffff:/, "") : null;
    const isSelfIp = (ip: string) =>
      ip === "127.0.0.1" || ip === this.advertiseHost || ip === this.httpBind || ip === this.tcpBind;
    const ips =
      port === 0
        ? []
        : Array.from(
            new Set([
              ...(Array.isArray(input.ips) ? input.ips.filter((x) => typeof x === "string" && x && !isSelfIp(x)) : []),
              ...(remoteIpClean && !isSelfIp(remoteIpClean) ? [remoteIpClean] : []),
            ]),
          );
    const now = Date.now();
    const prevHost = this.getHost(hostId);
    if (prevHost && !prevHost.online && this.hostExpiryTimers.has(hostId)) {
      this.cancelHostExpiry(hostId);
      this.broadcastBotChanges(prevHost, { ...prevHost, online: true }, now);
    }
    const bots = Array.isArray(input.bots) ? input.bots : [];
    const schedules = Array.isArray(input.schedules) ? input.schedules : [];
    this.db
      .prepare(
        `INSERT INTO cp_hosts (host_id, hostname, ips_json, port, api_token, bots_json, schedules_json, version, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id) DO UPDATE SET
           hostname = excluded.hostname,
           ips_json = excluded.ips_json,
           port = excluded.port,
           api_token = excluded.api_token,
           bots_json = excluded.bots_json,
           schedules_json = excluded.schedules_json,
           version = excluded.version,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        hostId,
        input.hostname || hostId,
        JSON.stringify(ips),
        port,
        input.apiToken,
        JSON.stringify(bots),
        JSON.stringify(schedules),
        input.version ?? null,
        now,
      );
    this.reconcileButlerAppointment();

    const mailbox = this.pullPendingMailbox(hostId);
    const host = this.getHost(hostId)!;
    this.broadcastBotChanges(host, prevHost, now);
    this.scheduleHostExpiry(host);
    return { host, mailbox };
  }

  private cancelHostExpiry(hostId: string): void {
    clearTimeout(this.hostExpiryTimers.get(hostId));
    this.hostExpiryTimers.delete(hostId);
  }

  private scheduleHostExpiry(host: RegisteredHostRecord): void {
    const { hostId, lastSeenAt } = host;
    this.cancelHostExpiry(hostId);
    if (this.stopped || !host.online || !host.bots.length) return;
    const check = () => {
      const now = Date.now();
      const remaining = lastSeenAt + this.hostOnlineTtlMs - now;
      if (remaining <= 0) {
        this.hostExpiryTimers.delete(hostId);
        this.broadcastBotChanges({ ...host, online: false }, host, now);
        return;
      }
      const timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
      this.hostExpiryTimers.set(hostId, timer.unref());
    };
    check();
  }

  private broadcastBotChanges(host: RegisteredHostRecord, prevHost: RegisteredHostRecord | null, now: number): void {
    const { hostId } = host;
    const prevSigByBot = new Map<string, string>();
    for (const pb of prevHost?.bots ?? []) {
      const normalizedPrev = this.normalizeBotSummary(pb, hostId, Boolean(prevHost?.online));
      prevSigByBot.set(normalizedPrev.id, botStatusSignature(normalizedPrev));
    }
    for (const b of host.bots) {
      const normalized = this.normalizeBotSummary(b, hostId, host.online);
      const nextSig = botStatusSignature(normalized);
      if (prevSigByBot.get(normalized.id) !== nextSig) {
        this.broadcastFleetEvent("bot.status", {
          host_id: hostId,
          bot_id: normalized.id,
          address: normalized.address,
          status: normalized.status,
          primary_state: normalized.primaryState,
          substate: normalized.substate ?? null,
          active_count: normalized.activeCount ?? 0,
          queued_count: normalized.queuedCount ?? 0,
          active_sessions: normalized.activeSessions ?? [],
          severity: normalized.severity ?? null,
          reason: normalized.statusReason ?? null,
          dm_done_at: normalized.dmDoneAt ?? 0,
          updated_at: now,
        });
      }
    }
  }

  private normalizeBotSummary(
    b: HostBotSummary,
    hostId: string,
    online: boolean,
  ): HostBotSummary & {
    status: BotDetailedStatus;
    primaryState: ReturnType<typeof derivePrimaryState>;
    substate: ReturnType<typeof normalizeBotExecutionSubstate>;
    activeCount: number;
    queuedCount: number;
    activeSessions: string[];
    severity: ReturnType<typeof deriveAttentionSeverity>;
    statusReason?: string;
    dmDoneAt: number;
  } {
    const raw = b as unknown as Record<string, unknown>;
    const status: BotDetailedStatus = online ? normalizeBotDetailedStatus(b.status) : "offline";
    const primaryState = derivePrimaryState(status);
    const activeSessions =
      online && Array.isArray(b.activeSessions)
        ? b.activeSessions.map(String)
        : online && Array.isArray(raw.active_sessions)
          ? (raw.active_sessions as unknown[]).map(String)
          : [];
    const activeCount = online
      ? Math.max(
          activeSessions.length,
          Number(b.activeCount ?? raw.active_count ?? (status === "working" ? 1 : 0)),
        )
      : 0;
    const queuedCount = online
      ? Number(b.queuedCount ?? raw.queued_count ?? (status === "queued" ? 1 : 0))
      : 0;
    const substate =
      online && (status === "working" || activeCount > 0)
        ? (normalizeBotExecutionSubstate(b.substate) ?? "think")
        : null;
    const severity = online ? (b.severity ?? deriveAttentionSeverity(status)) : null;
    const reasonRaw = b.statusReason ?? raw.status_reason ?? raw.reason;
    const statusReason =
      online && typeof reasonRaw === "string" && reasonRaw.trim()
        ? reasonRaw.trim()
        : undefined;
    const dmDoneAt = Number(b.dmDoneAt ?? raw.dm_done_at ?? 0) || 0;
    return {
      ...b,
      address: b.address || `${b.id}@${hostId}`,
      hostId: b.hostId || hostId,
      status,
      primaryState,
      substate,
      activeCount,
      queuedCount,
      activeSessions,
      severity,
      statusReason,
      dmDoneAt,
    };
  }

  getHost(hostId: string): RegisteredHostRecord | null {
    const row = this.db
      .prepare(
        `SELECT host_id, hostname, ips_json, port, api_token, bots_json, schedules_json, version, last_seen_at
         FROM cp_hosts WHERE host_id = ?`,
      )
      .get(hostId.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.hydrateHost(row) : null;
  }

  listHosts(): RegisteredHostRecord[] {
    const rows = this.db
      .prepare(
        `SELECT host_id, hostname, ips_json, port, api_token, bots_json, schedules_json, version, last_seen_at
         FROM cp_hosts ORDER BY host_id ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateHost(r));
  }

  private hydrateHost(row: Record<string, unknown>): RegisteredHostRecord {
    const ips = JSON.parse(String(row.ips_json || "[]")) as string[];
    const bots = JSON.parse(String(row.bots_json || "[]")) as HostBotSummary[];
    const schedules = JSON.parse(String(row.schedules_json || "[]")) as Array<Record<string, unknown>>;
    const lastSeenAt = Number(row.last_seen_at || 0);
    return {
      hostId: String(row.host_id),
      hostname: String(row.hostname || row.host_id),
      ips,
      preferredIp: pickPreferredIp(ips),
      port: Number(row.port ?? DEFAULT_HERDR_BRIDGE_PORT),
      apiToken: String(row.api_token || ""),
      bots,
      schedules,
      version: row.version ? String(row.version) : null,
      lastSeenAt,
      online: Date.now() - lastSeenAt < this.hostOnlineTtlMs,
    };
  }

  // ── Mailbox (Offline Persistence) ──

  enqueueMailbox(opts: {
    targetHost: string;
    targetBot: string;
    kind: "room_turn" | "peer_send";
    payload: Record<string, unknown>;
  }): MailboxEntry {
    const id = `mbx-${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cp_mailbox (id, target_host, target_bot, kind, payload_json, status, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      )
      .run(id, opts.targetHost.toLowerCase(), opts.targetBot, opts.kind, JSON.stringify(opts.payload), now);
    return {
      id,
      targetHost: opts.targetHost.toLowerCase(),
      targetBot: opts.targetBot,
      kind: opts.kind,
      payload: opts.payload,
      status: "pending",
      createdAt: now,
      deliveredAt: null,
    };
  }

  pullPendingMailbox(targetHost: string, limit = 20): MailboxEntry[] {
    const now = Date.now();
    const rows = this.db
      .prepare(
        `SELECT id, target_host, target_bot, kind, payload_json, status, created_at, delivered_at
         FROM cp_mailbox WHERE target_host = ? AND (
           (kind IN ('room_turn','peer_send') AND status='pending') OR
           (kind='room_turn' AND status='delivered' AND delivered_at<=? AND json_extract(payload_json,'$.message_id') IS NOT NULL)
         ) ORDER BY COALESCE(delivered_at,created_at),rowid LIMIT ?`,
      )
      .all(targetHost.toLowerCase(), now - 150_000, limit) as Array<Record<string, unknown>>;
    const items: MailboxEntry[] = [];
    for (const r of rows) {
      const payload = JSON.parse(String(r.payload_json)) as Record<string, unknown>;
      if (r.kind === "room_turn") {
        const roomId = String(payload.room_id);
        const member = r.target_bot + "@" + r.target_host;
        if (!this.getRoom(roomId)?.members.includes(member)) {
          this.db.prepare("DELETE FROM cp_mailbox WHERE id=?").run(String(r.id));
          continue;
        }
        if (r.status === "pending") {
          const packet = this.groupMemory.queuedContext(roomId, Number(payload.memory_event || 0), String(payload.text),
            member, Array.isArray(payload.memory_hints) ? payload.memory_hints.map(String) : []);
          payload.recent_context = packet.context;
          payload.memory_evidence = packet.evidence;
        }
      }
      this.db.prepare(`UPDATE cp_mailbox SET status='delivered', delivered_at=?, payload_json=? WHERE id=?`)
        .run(now, JSON.stringify(payload), String(r.id));
      items.push({
        id: String(r.id), targetHost: String(r.target_host), targetBot: String(r.target_bot),
        kind: String(r.kind) as MailboxEntry["kind"], payload, status: "delivered",
        createdAt: Number(r.created_at), deliveredAt: now,
      });
    }
    return items;
  }

  ackMailbox(id: string, result?: { roomId?: string; sender?: string; senderName?: string; senderHost?: string; replyText?: string; failed?: boolean }, machine?: string): boolean {
    const row = this.db.prepare(`SELECT target_host,target_bot,kind,payload_json FROM cp_mailbox
      WHERE id=? AND kind IN ('room_turn','peer_send') AND status!='acked'`).get(id);
    if (!row || (machine && row.target_host !== machine)) return false;
    if (row.kind === "room_turn") {
      const payload = JSON.parse(String(row.payload_json));
      const roomId = String(payload.room_id);
      const member = row.target_bot + "@" + row.target_host;
      if (!this.getRoom(roomId)?.members.includes(member)) return false;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const reply = result?.replyText ? roomStore.appendMessage(this.db, roomId, {
          sender: member, senderName: result.senderName || String(row.target_bot),
          senderHost: String(row.target_host), role: result.failed ? "system" : "assistant", text: result.replyText,
        }) : null;
        if (!result?.failed && payload.memory_event) this.groupMemory.complete(roomId, {
          event: payload.memory_event, evidence: payload.memory_evidence, context: "",
        }, member, result?.replyText ?? "", reply ? String(reply.seq) : undefined);
        this.db.prepare("UPDATE cp_mailbox SET status='acked' WHERE id=?").run(id);
        this.db.exec("COMMIT");
        if (reply) this.notifyRoomMessage(roomId, reply);
        return true;
      } catch (err) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw err;
      }
    }
    this.db.prepare("UPDATE cp_mailbox SET status='acked' WHERE id=?").run(id);
    return true;
  }

  // ── Authoritative Cross-Host Group Rooms ──

  listRooms(): FederatedRoomRecord[] {
    return roomStore.listRooms(this.db);
  }

  getRoom(roomId: string): FederatedRoomRecord | null {
    return roomStore.getRoom(this.db, roomId);
  }

  createRoom(opts: Record<string, unknown>): FederatedRoomRecord {
    const room = roomStore.createRoom(this.db, roomSettings(opts));
    this.broadcastRoomUpdate(room);
    return room;
  }

  updateRoom(roomId: string, patch: Record<string, unknown>): FederatedRoomRecord {
    const current = this.getRoom(roomId);
    if (!current) throw new Error("Room not found: " + roomId);
    const room = updateRoom(this.db, "cp_rooms", current, roomSettings(patch, current));
    for (const member of current.members) {
      if (room.members.includes(member)) continue;
      this.groupMemory.forget(roomId, member);
      this.db.prepare(`DELETE FROM cp_mailbox WHERE kind='room_turn' AND json_extract(payload_json,'$.room_id')=?
        AND target_bot || '@' || target_host=? AND status!='acked'`).run(roomId, member);
    }
    this.broadcastRoomUpdate(room);
    return room;
  }

  private broadcastRoomUpdate(room: FederatedRoomRecord) {
    this.broadcastToRoom(room.id, "room.updated", { room });
    if (this.sseClients.size) this.sendFleetSse("fleet.snapshot", this.buildFleetSnapshot());
  }

  deleteRoom(roomId: string): boolean {
    this.groupMemory.forget(roomId);
    this.db.prepare("DELETE FROM cp_mailbox WHERE kind='room_turn' AND json_extract(payload_json,'$.room_id')=?").run(roomId);
    return roomStore.deleteRoom(this.db, roomId);
  }

  listRoomMessages(roomId: string, limit = 80): FederatedRoomMessage[] {
    return roomStore.listMessages(this.db, roomId, limit);
  }

  appendRoomMessage(
    roomId: string,
    msg: Omit<FederatedRoomMessage, "id" | "roomId" | "seq" | "createdAt">,
  ): FederatedRoomMessage {
    const full = roomStore.appendMessage(this.db, roomId, msg);
    this.notifyRoomMessage(roomId, full);
    return full;
  }

  private notifyRoomMessage(roomId: string, full: FederatedRoomMessage) {
    this.broadcastToRoom(roomId, "event.committed", {
      session_id: `room:${roomId}`,
      ...roomMessageEvent(full),
    });
    this.broadcastToRoom(roomId, "room.message", { room_id: roomId, message: full });
  }

  async postToRoom(
    roomId: string,
    opts: { text: string; sender?: string; senderName?: string; targets?: string[]; wait?: boolean },
  ): Promise<{ userMessage: FederatedRoomMessage; dispatched: string[]; queued: string[]; replies?: FederatedRoomMessage[] }> {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room "${roomId}" not found`);
    const text = String(opts.text || "").trim();
    if (!text) throw new Error("Message text is required");

    const targets = resolveRoomTargets(room, text, opts.targets);

    const userMessage = this.appendRoomMessage(roomId, {
      sender: opts.sender || "owner",
      senderName: opts.senderName || "Owner",
      senderHost: "control-plane",
      role: "user",
      text,
    });

    const { tasks, queued, replies } = dispatchControlRoom(this, {
      room, roomId, text, userMessage, targets,
      memory: this.groupMemory,
      question: this.groupMemory.begin(roomId, "project", {
        speaker: userMessage.sender, source: String(userMessage.seq), text,
      }, true),
      parseAddress: (member) => parseBotAddress(member, ""),
      stopped: () => this.stopped,
      callHost: callHostTcpRpc,
      broadcast: (id, method, payload) => this.broadcastToRoom(id, method, payload),
    });

    if (opts.wait) {
      await Promise.all(tasks);
      return { userMessage, dispatched: targets, queued, replies };
    }
    return { userMessage, dispatched: targets, queued };
  }

  async sendBotTurn(
    address: string,
    text: string,
    expectedBotUuid?: string,
  ): Promise<{ ok: boolean; reply?: string; queued?: boolean; error?: string }> {
    const parsed = parseBotAddress(address, "");
    if (!parsed.botId || !parsed.hostId) {
      throw new ControlPlaneHttpError(400, 'Target address must be "<bot>@<host>"');
    }
    const target = this.resolveRegisteredBot(parsed.hostId, parsed.botId);
    if ("error" in target) throw new ControlPlaneHttpError(404, target.error);
    if (expectedBotUuid !== undefined && (typeof expectedBotUuid !== "string" || expectedBotUuid.trim() !== target.uuid)) {
      throw new ControlPlaneHttpError(409, "bot_uuid does not match target bot");
    }
    const host = target.host;
    const payload: Record<string, unknown> = {
      bot_id: target.botId,
      bot_uuid: target.uuid,
      from: "owner@control-plane",
      text,
    };
    if (!host.online || !host.preferredIp || !host.apiToken) {
      this.enqueueMailbox({
        targetHost: host.hostId.toLowerCase(),
        targetBot: target.botId,
        kind: "peer_send",
        payload,
      });
      return { ok: true, queued: true };
    }
    const res = await callHostTcpRpc<{ text?: string; error?: string }>({
      host: host.preferredIp,
      port: host.port,
      token: host.apiToken,
      method: "peer.send_message",
      params: payload,
      timeoutMs: 120_000,
    });
    return { ok: !res?.error, reply: res?.text, error: res?.error };
  }

  countPendingMailboxByBot(): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT target_host, target_bot, COUNT(*) AS cnt
         FROM cp_mailbox WHERE status = 'pending' GROUP BY target_host, target_bot`,
      )
      .all() as Array<{ target_host: string; target_bot: string; cnt: number }>;
    const counts = new Map<string, number>();
    for (const r of rows) {
      counts.set(`${r.target_bot}@${r.target_host}`, Number(r.cnt || 0));
    }
    return counts;
  }

  buildFleetSnapshot(): Record<string, unknown> {
    const hosts = this.listHosts();
    const rooms = this.listRooms();
    const mailboxCounts = this.countPendingMailboxByBot();
    let totalUnread = 0;
    const roomTcpAddr = this.tcpPort > 0 ? `${this.advertiseHost}:${this.tcpPort}` : null;
    const butler = this.getActiveButler();
    const butlerAddress = butler?.address ?? null;
    const butlerUuid = butler?.uuid ?? null;
    const matchesButler = (address: unknown, uuid: unknown): boolean =>
      butlerAddress !== null &&
      typeof butlerUuid === "string" &&
      butlerUuid.length > 0 &&
      typeof address === "string" &&
      address === butlerAddress &&
      typeof uuid === "string" &&
      uuid === butlerUuid;
    const bots: Array<Record<string, unknown>> = [];
    const normalizedHosts: Array<{ host: RegisteredHostRecord; bots: Array<ReturnType<MegrezControlPlane["normalizeBotSummary"]>> }> = [];
    for (const h of hosts) {
      const tcpAddr = h.preferredIp ? `${h.preferredIp}:${h.port}` : null;
      const hostBots = h.bots.map((b) => this.normalizeBotSummary(b, h.hostId, h.online));
      normalizedHosts.push({ host: h, bots: hostBots });
      for (const b of hostBots) {
        const address = b.address;
        const pendingInbox = mailboxCounts.get(address) ?? 0;
        totalUnread += pendingInbox;
        const isButler = matchesButler(address, b.uuid);
        bots.push({
          id: b.id,
          uuid: b.uuid ?? null,
          address,
          name: b.name || b.id,
          role: b.role || "",
          rank: isButler ? "chief" : "sub",
          tier: isButler ? "chief" : "bot",
          host: h.hostId,
          works: [h.hostId],
          runtime: "megrez",
          engine: b.engine ?? "mizar",
          cwd: b.cwd,
          protocol: b.engine === "agy" ? "agy-acp" : "megrez-lifeline",
          protocol_version: "2.0",
          bridge_version: "megrez",
          model: b.model || null,
          autonomy: "L2",
          tcp_addr: tcpAddr,
          direct_megrez: true,
          status: b.status,
          primary_state: b.primaryState,
          substate: b.substate,
          active_count: b.activeCount,
          queued_count: b.queuedCount,
          active_sessions: b.activeSessions,
          severity: b.severity,
          status_reason: b.statusReason ?? null,
          dm_done_at: b.dmDoneAt,
          offline: !h.online,
          last_active_at: Number(b.lastActiveAt ?? (b as unknown as { last_active_at?: number }).last_active_at ?? 0),
          inbox_unread: pendingInbox,
          outbox_unread: 0,
        });
      }
    }
    const chiefBot = butler ? bots.find((b) => matchesButler(b.address, b.uuid)) : undefined;
    return {
      mode: "autonomous-megrez",
      control_plane: {
        http_addr: `${this.advertiseHost}:${this.httpPort}`,
        tcp_addr: roomTcpAddr,
        online: true,
      },
      butler,
      chief: chiefBot?.id ?? null,
      chief_address: chiefBot?.address ?? null,
      hub_machine: null,
      hub_machines: hosts.map((h) => ({
        name: h.hostId,
        state: h.online ? "connected" : "offline",
        role: "peer",
        transport: "control-plane",
        tcp_addr: h.preferredIp ? `${h.preferredIp}:${h.port}` : null,
        bots: h.bots.length,
        last_seen_at: h.lastSeenAt,
      })),
      hosts: normalizedHosts.map(({ host: h, bots: hostBots }) => ({
        hostId: h.hostId,
        hostname: h.hostname,
        state: h.online ? "connected" : "offline",
        online: h.online,
        ips: h.ips,
        tcpAddr: h.preferredIp ? `${h.preferredIp}:${h.port}` : null,
        port: h.port,
        bots: hostBots,
        lastSeenAt: h.lastSeenAt,
      })),
      bots,
      rooms: rooms.map((r) => ({
        id: r.id,
        name: r.name,
        members: r.members,
        steward: r.steward,
        anchor_host: process.env.MEGREZ_CP_HOST_ID?.trim() || "control-plane",
        tcp_addr: roomTcpAddr,
        is_room: true,
      })),
      works: [],
      schedules: hosts.flatMap((h) =>
        h.schedules.map((s) => ({ ...s, hostId: String(s.hostId ?? h.hostId) })),
      ),
      proposals: [],
      unread_reports: totalUnread,
    };
  }

  // ── HTTP Router ──

  private authenticateToken(tok: string): { role: "owner" } | { role: "machine"; hostId: string } | { role: "revoked"; hostId: string } | null {
    if (!tok) return null;
    if (tokenEquals(this.ownerToken, tok)) {
      return { role: "owner" };
    }
    const row = this.db
      .prepare("SELECT host_id, revoked FROM cp_machines WHERE key_hash = ?")
      .get(hashSecret(tok)) as { host_id?: string; revoked?: number } | undefined;
    if (!row?.host_id) return null;
    if (Number(row.revoked) === 1) return { role: "revoked", hostId: String(row.host_id) };
    return { role: "machine", hostId: String(row.host_id) };
  }

  private authenticateRequest(req: http.IncomingMessage) {
    const auth = String(req.headers.authorization || "");
    const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    return this.authenticateToken(tok);
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(data),
    });
    res.end(data);
  }

  private preparePeerDispatch(
    auth: { role: "owner" } | { role: "machine"; hostId: string },
    input: { kind: PeerDispatchKind; targetHost: string; targetBot: string; rawPayload: Record<string, unknown> },
  ): PreparedPeerDispatch {
    const target = this.resolveRegisteredBot(input.targetHost, input.targetBot);
    if ("error" in target) throw new ControlPlaneHttpError(404, target.error);
    const rawPayload = input.rawPayload;
    const fromRaw = rawPayload.from;
    if (typeof fromRaw !== "string" || !fromRaw.trim()) {
      throw new ControlPlaneHttpError(400, "payload.from is required");
    }
    let from = "";
    if (input.kind === "hc_event") {
      if (auth.role !== "machine") {
        throw new ControlPlaneHttpError(403, "hc_event requires a machine credential from the originating host");
      }
      const cleanFrom = fromRaw.trim();
      if (!cleanFrom.startsWith("hc:")) {
        throw new ControlPlaneHttpError(400, "hc_event from must use hc:<host>/<terminal>");
      }
      const slash = cleanFrom.indexOf("/", 3);
      if (slash < 0) {
        throw new ControlPlaneHttpError(400, "hc_event from must include host and terminal");
      }
      const fromHost = cleanFrom.slice(3, slash).trim();
      const suffix = cleanFrom.slice(slash + 1).trim();
      if (!fromHost || !suffix) {
        throw new ControlPlaneHttpError(400, "hc_event from must include host and terminal");
      }
      if (fromHost.toLowerCase() !== auth.hostId.toLowerCase()) {
        throw new ControlPlaneHttpError(403, "hc_event from host must match the authenticated host");
      }
      from = `hc:${fromHost.toLowerCase()}/${suffix}`;
    } else if (fromRaw.trim().toLowerCase().startsWith("hc:")) {
      throw new ControlPlaneHttpError(400, "hc: sender is only valid for hc_event");
    } else if (auth.role === "machine") {
      const parsedFrom = parseBotAddress(fromRaw, "");
      if (!parsedFrom.botId || !parsedFrom.hostId || parsedFrom.hostId !== auth.hostId.toLowerCase()) {
        throw new ControlPlaneHttpError(403, "from must belong to the authenticated host");
      }
      if (parsedFrom.botId === "owner" || parsedFrom.botId === "control-plane") {
        throw new ControlPlaneHttpError(403, "from cannot impersonate owner or control-plane");
      }
      const sender = this.resolveRegisteredBot(auth.hostId, parsedFrom.botId);
      if ("error" in sender) {
        throw new ControlPlaneHttpError(403, `from must be a registered bot on "${auth.hostId}"`);
      }
      from = parseBotAddress(sender.address, auth.hostId).canonical;
    } else {
      const cleanFrom = fromRaw.trim();
      const lower = cleanFrom.toLowerCase();
      if (lower === "owner" || lower === "owner@control-plane") {
        from = lower;
      } else {
        const parsedFrom = parseBotAddress(cleanFrom, "");
        if (!parsedFrom.botId || !parsedFrom.hostId) {
          throw new ControlPlaneHttpError(403, "from must be Owner or a registered bot");
        }
        const sender = this.resolveRegisteredBot(parsedFrom.hostId, parsedFrom.botId);
        if ("error" in sender) {
          throw new ControlPlaneHttpError(403, "from must be Owner or a registered bot");
        }
        from = parseBotAddress(sender.address, parsedFrom.hostId).canonical;
      }
    }
    if (rawPayload.bot_id !== undefined) {
      if (
        typeof rawPayload.bot_id !== "string" ||
        rawPayload.bot_id.trim().toLowerCase() !== target.botId.toLowerCase()
      ) {
        throw new ControlPlaneHttpError(400, "payload.bot_id does not match target_bot");
      }
    }
    if (rawPayload.bot_uuid !== undefined) {
      if (typeof rawPayload.bot_uuid !== "string" || rawPayload.bot_uuid.trim() !== target.uuid) {
        throw new ControlPlaneHttpError(409, "payload.bot_uuid does not match target bot");
      }
    }
    const keys = Object.keys(rawPayload);
    if (input.kind === "message") {
      const allowed = new Set(["bot_id", "bot_uuid", "from", "text", "kind"]);
      for (const key of keys) {
        if (!allowed.has(key)) throw new ControlPlaneHttpError(400, `Unsupported message payload field "${key}"`);
      }
      if (rawPayload.kind !== undefined && rawPayload.kind !== "message") {
        throw new ControlPlaneHttpError(400, "payload.kind does not match message dispatch");
      }
      if (typeof rawPayload.text !== "string" || !rawPayload.text.trim()) {
        throw new ControlPlaneHttpError(400, "payload.text is required");
      }
      const params: Record<string, unknown> = {
        bot_id: target.botId,
        bot_uuid: target.uuid,
        from,
        text: rawPayload.text,
      };
      return {
        targetHost: target.host.hostId.toLowerCase(),
        targetBotId: target.botId,
        host: target.host,
        rpcMethod: "peer.send_message",
        params,
        mailboxPayload: { ...params },
      };
    }
    const allowed = new Set([
      "kind",
      "bot_id",
      "bot_uuid",
      "from",
      "input",
      "idempotency_key",
      "terminal",
      "work_id",
      "event_kind",
    ]);
    for (const key of keys) {
      if (!allowed.has(key)) throw new ControlPlaneHttpError(400, `Unsupported hc_event payload field "${key}"`);
    }
    if (rawPayload.kind !== undefined && rawPayload.kind !== "hc_event") {
      throw new ControlPlaneHttpError(400, "payload.kind does not match hc_event dispatch");
    }
    if (typeof rawPayload.input !== "string" || !rawPayload.input.trim()) {
      throw new ControlPlaneHttpError(400, "payload.input is required");
    }
    const params: Record<string, unknown> = {
      bot_id: target.botId,
      bot_uuid: target.uuid,
      from,
      input: rawPayload.input,
    };
    for (const field of ["idempotency_key", "terminal", "work_id", "event_kind"] as const) {
      const value = rawPayload[field];
      if (value === undefined) continue;
      if (typeof value !== "string") {
        throw new ControlPlaneHttpError(400, `payload.${field} must be a string`);
      }
      if (field === "idempotency_key" && !value.trim()) continue;
      params[field] = value;
    }
    return {
      targetHost: target.host.hostId.toLowerCase(),
      targetBotId: target.botId,
      host: target.host,
      rpcMethod: "peer.hc_event",
      params,
      mailboxPayload: { kind: "hc_event", ...params },
    };
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://localhost");
    const method = req.method || "GET";

    if (method === "GET" && url.pathname === "/healthz") {
      const hosts = this.listHosts();
      return this.sendJson(res, 200, {
        ok: true,
        hosts_online: hosts.filter((h) => h.online).length,
        hosts_total: hosts.length,
        rooms_total: this.listRooms().length,
        uptime_ms: Date.now() - this.startedAt,
      });
    }


    const auth = this.authenticateRequest(req);
    if (!auth) {
      return this.sendJson(res, 401, { ok: false, error: "Unauthorized" });
    }
    if (auth.role === "revoked") {
      return this.sendJson(res, 403, { ok: false, error: `Machine "${auth.hostId}" key has been revoked` });
    }

    try {
      // ── Control Plane Governance (Owner-only) ──
      if (url.pathname.startsWith("/v1/cp/")) {
        if (auth.role !== "owner") {
          return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
        }
        if (method === "GET" && url.pathname === "/v1/cp/status") {
          const hosts = this.listHosts();
          return this.sendJson(res, 200, {
            ok: true,
            butler: this.getActiveButler(),
            machines: this.listEnrolledMachines(),
            hosts_online: hosts.filter((h) => h.online).length,
            hosts_total: hosts.length,
            rooms_total: this.listRooms().length,
            uptime_ms: Date.now() - this.startedAt,
          });
        }
        if (method === "POST" && url.pathname === "/v1/cp/enroll") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          const enrolled = this.enrollMachine(String(body.host_id || ""));
          return this.sendJson(res, 201, {
            ok: true,
            host_id: enrolled.hostId,
            machine_token: enrolled.machineToken,
            key_prefix: enrolled.keyPrefix,
          });
        }
        if (method === "POST" && url.pathname === "/v1/cp/revoke") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          const hostId = String(body.host_id || "").trim().toLowerCase();
          const revoked = this.revokeMachine(hostId);
          return this.sendJson(res, 200, { ok: true, host_id: hostId, revoked });
        }
        if (method === "POST" && url.pathname === "/v1/cp/butler") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          const butler = this.setActiveButler(
            String(body.address || ""),
            typeof body.uuid === "string" ? body.uuid : undefined,
          );
          return this.sendJson(res, 200, { ok: true, butler });
        }
        if (method === "POST" && url.pathname === "/v1/cp/rotate-owner") {
          const ownerToken = this.rotateOwnerToken();
          return this.sendJson(res, 200, { ok: true, owner_token: ownerToken });
        }
        if (method === "POST" && url.pathname === "/v1/cp/owner-binding") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          if (body.action !== "bind" && body.action !== "unbind") {
            throw new ControlPlaneHttpError(400, 'action must be "bind" or "unbind"');
          }
          const binding = this.normalizeOwnerBinding(body);
          if (!binding) throw new ControlPlaneHttpError(400, "platform, account_id and user_id are required");
          if (body.action === "bind") {
            this.db
              .prepare(
                "INSERT OR REPLACE INTO cp_owner_bindings (platform, account_id, user_id, bound_at) VALUES (?, ?, ?, ?)",
              )
              .run(binding.platform, binding.accountId, binding.userId, Date.now());
          } else {
            this.db
              .prepare("DELETE FROM cp_owner_bindings WHERE platform = ? AND account_id = ? AND user_id = ?")
              .run(binding.platform, binding.accountId, binding.userId);
          }
          return this.sendJson(res, 200, {
            ok: true,
            action: body.action,
            bound: body.action === "bind",
            platform: binding.platform,
            account_id: binding.accountId,
            user_id: binding.userId,
          });
        }
        if (method === "POST" && url.pathname === "/v1/cp/chief-grant") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          const uuidRaw = body.uuid;
          const epochRaw = body.epoch;
          if (typeof uuidRaw !== "string" || !uuidRaw.trim()) {
            throw new ControlPlaneHttpError(400, "uuid is required");
          }
          if (typeof epochRaw !== "number" || !Number.isInteger(epochRaw) || epochRaw <= 0) {
            throw new ControlPlaneHttpError(400, "epoch must be a positive integer");
          }
          const issued = this.issueChiefGrant(uuidRaw.trim(), epochRaw);
          if (!issued) {
            return this.sendJson(res, 409, { ok: false, error: "Chief appointment does not match uuid and epoch" });
          }
          return this.sendJson(res, 200, { ok: true, uuid: issued.uuid, epoch: issued.epoch, token: issued.token });
        }
        if (method === "POST" && url.pathname === "/v1/cp/host-rpc") {
          const body = await readJsonBody(req);
          const currentAuth = this.authenticateRequest(req);
          if (!currentAuth || currentAuth.role !== "owner") {
            return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
          }
          const allowedMethods = new Set([
            "bot.create",
            "bot.delete",
            "bot.inspect",
            "bot.set_workspace",
            "bot.rename",
            "bot.recover",
            "schedules.list",
            "schedules.create",
            "schedules.update",
            "schedules.run",
            "schedules.runs",
            "schedules.delete",
          ]);
          const hostIdRaw = body.host_id;
          const methodRaw = body.method;
          if (typeof hostIdRaw !== "string" || !hostIdRaw.trim()) {
            throw new ControlPlaneHttpError(400, "host_id is required");
          }
          if (typeof methodRaw !== "string" || !allowedMethods.has(methodRaw.trim())) {
            throw new ControlPlaneHttpError(400, "Unsupported host RPC method");
          }
          const rawParams = body.params;
          let inputParams: Record<string, unknown> = {};
          if (rawParams !== undefined) {
            if (!isRecordObject(rawParams)) {
              throw new ControlPlaneHttpError(400, "params must be an object");
            }
            inputParams = rawParams;
          }
          const rawBotId = body.bot_id;
          const rawBotUuid = body.bot_uuid;
          if (rawBotId !== undefined && typeof rawBotId !== "string") {
            throw new ControlPlaneHttpError(400, "bot_id must be a string");
          }
          if (rawBotUuid !== undefined && typeof rawBotUuid !== "string") {
            throw new ControlPlaneHttpError(400, "bot_uuid must be a string");
          }
          const hostId = hostIdRaw.trim().toLowerCase();
          const rpcMethod = methodRaw.trim();
          if (this.isMachineRevoked(hostId)) {
            return this.sendJson(res, 403, { ok: false, error: `Machine "${hostId}" key has been revoked` });
          }
          const host = this.getHost(hostId);
          if (!host) return this.sendJson(res, 404, { ok: false, error: `Unknown host "${hostId}"` });
          if (!host.online) return this.sendJson(res, 409, { ok: false, error: `Host "${hostId}" is offline` });
          if (!host.preferredIp || !host.apiToken) {
            return this.sendJson(res, 503, { ok: false, error: `Host "${hostId}" has no reachable endpoint` });
          }
          const params: Record<string, unknown> = { ...inputParams };
          let targetBotId: string | undefined;
          if (rpcMethod.startsWith("bot.") && rpcMethod !== "bot.create") {
            if (typeof rawBotId !== "string" || !rawBotId.trim()) {
              throw new ControlPlaneHttpError(400, "bot_id is required for this method");
            }
            if (typeof rawBotUuid !== "string" || !rawBotUuid.trim()) {
              throw new ControlPlaneHttpError(400, "bot_uuid is required for this method");
            }
            const target = this.resolveRegisteredBot(hostId, rawBotId.trim());
            if ("error" in target) throw new ControlPlaneHttpError(404, target.error);
            if (target.uuid !== rawBotUuid.trim()) {
              throw new ControlPlaneHttpError(409, "bot_uuid does not match target bot");
            }
            const requestedExpected = params.expected_bot_uuid;
            if (
              requestedExpected !== undefined &&
              (typeof requestedExpected !== "string" || requestedExpected.trim() !== target.uuid)
            ) {
              throw new ControlPlaneHttpError(409, "params.expected_bot_uuid does not match target bot");
            }
            if (params.bot_id !== undefined) {
              if (
                typeof params.bot_id !== "string" ||
                params.bot_id.trim().toLowerCase() !== target.botId.toLowerCase()
              ) {
                throw new ControlPlaneHttpError(409, "params.bot_id does not match target bot");
              }
            }
            if (params.id !== undefined) {
              if (typeof params.id !== "string" || params.id.trim().toLowerCase() !== target.botId.toLowerCase()) {
                throw new ControlPlaneHttpError(409, "params.id does not match target bot");
              }
            }
            targetBotId = target.botId;
            params.bot_id = target.botId;
            params.expected_bot_uuid = target.uuid;
            if (rpcMethod === "bot.delete") params.id = target.botId;
          } else if (rpcMethod === "bot.create") {
            if (typeof params.id !== "string" || !params.id.trim()) {
              throw new ControlPlaneHttpError(400, "params.id is required");
            }
          } else if (rawBotId !== undefined || rawBotUuid !== undefined) {
            if (
              typeof rawBotId !== "string" ||
              !rawBotId.trim() ||
              typeof rawBotUuid !== "string" ||
              !rawBotUuid.trim()
            ) {
              throw new ControlPlaneHttpError(400, "bot_id and bot_uuid must be provided together");
            }
            const target = this.resolveRegisteredBot(hostId, rawBotId.trim());
            if ("error" in target) throw new ControlPlaneHttpError(404, target.error);
            if (target.uuid !== rawBotUuid.trim()) {
              throw new ControlPlaneHttpError(409, "bot_uuid does not match target bot");
            }
            targetBotId = target.botId;
          }
          try {
            const result = await callHostTcpRpc<Record<string, unknown>>({
              host: host.preferredIp,
              port: host.port,
              token: host.apiToken,
              method: rpcMethod,
              params,
              ...(targetBotId ? { botId: targetBotId } : {}),
              timeoutMs: 120_000,
            });
            return this.sendJson(res, 200, { ok: true, result });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (err instanceof HostRpcCallError && err.kind === "rejected") {
              return this.sendJson(res, 502, {
                ok: false,
                error: message,
                rejected: true,
                delivered: false,
              });
            }
            const timedOut = err instanceof HostRpcCallError ? err.kind === "timeout" : /timeout/i.test(message);
            return this.sendJson(res, timedOut ? 504 : 502, {
              ok: false,
              error: message,
              result_unknown: true,
            });
          }
        }
      }

      if (method === "POST" && url.pathname === "/v1/owner/verify") {
        const body = await readJsonBody(req);
        const currentAuth = this.authenticateRequest(req);
        if (!currentAuth) return this.sendJson(res, 401, { ok: false, error: "Unauthorized" });
        if (currentAuth.role === "revoked") {
          return this.sendJson(res, 403, { ok: false, error: `Machine "${currentAuth.hostId}" key has been revoked` });
        }
        const binding = this.normalizeOwnerBinding(body);
        return this.sendJson(res, 200, { ok: true, owner: binding ? this.hasOwnerBinding(binding) : false });
      }

      if (method === "POST" && url.pathname === "/v1/work/send") {
        const body = await readJsonBody(req);
        const machine = this.currentWorkHost(req, auth);
        if (!machine.ok) return this.sendJson(res, machine.status, { ok: false, error: machine.error });
        let event: WorkEvent;
        try {
          event = parseWorkEvent(body);
        } catch (err) {
          return this.sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid WorkEvent",
          });
        }
        const originToExecutor = event.kind === "submit" || event.kind === "cancel";
        const callerHost = event.callerHost.trim().toLowerCase();
        const calleeHost = event.calleeHost.trim().toLowerCase();
        const expectedSenderHost = originToExecutor ? callerHost : calleeHost;
        const targetHost = originToExecutor ? calleeHost : callerHost;
        if (expectedSenderHost !== machine.hostId) {
          return this.sendJson(res, 403, { ok: false, error: "WorkEvent sender does not match authenticated host" });
        }
        const callerEndpoint = this.resolveWorkEndpoint(event.callerHost, event.callerBotId, event.callerUuid);
        if (!callerEndpoint.ok) {
          return this.sendJson(res, callerEndpoint.status, { ok: false, error: callerEndpoint.error });
        }
        const calleeEndpoint = this.resolveWorkEndpoint(event.calleeHost, event.calleeBotId, event.calleeUuid);
        if (!calleeEndpoint.ok) {
          return this.sendJson(res, calleeEndpoint.status, { ok: false, error: calleeEndpoint.error });
        }
        if (callerEndpoint.private !== false || calleeEndpoint.private !== false) {
          return this.sendJson(res, 403, { ok: false, error: "Work endpoints must not be private" });
        }
        if (!originToExecutor && !this.workMailbox.hasDispatchFor(event)) {
          return this.sendJson(res, 409, { ok: false, error: "Work receipt does not match an existing dispatch" });
        }
        const sent = this.workMailbox.send(event, machine.hostId, targetHost);
        if (!sent.ok) {
          return this.sendJson(res, 409, { ok: false, error: "Work event key conflict" });
        }
        return this.sendJson(res, 200, { ok: true, received: sent.received });
      }

      if (method === "GET" && url.pathname === "/v1/work/pull") {
        const machine = this.currentWorkHost(req, auth);
        if (!machine.ok) return this.sendJson(res, machine.status, { ok: false, error: machine.error });
        return this.sendJson(res, 200, { ok: true, events: this.workMailbox.pull(machine.hostId) });
      }

      if (method === "POST" && url.pathname === "/v1/work/ack") {
        const body = await readJsonBody(req);
        const machine = this.currentWorkHost(req, auth);
        if (!machine.ok) return this.sendJson(res, machine.status, { ok: false, error: machine.error });
        const key = body.key;
        if (typeof key !== "string" || !key.trim()) {
          return this.sendJson(res, 400, { ok: false, error: "key is required" });
        }
        const acked = this.workMailbox.ack(machine.hostId, key.trim());
        if (!acked) {
          return this.sendJson(res, 404, { ok: false, error: "Work event not found" });
        }
        return this.sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && url.pathname === "/v1/work-replies") {
        const body = await readJsonBody(req);
        const machine = this.currentWorkHost(req, auth);
        if (!machine.ok) return this.sendJson(res, machine.status, { ok: false, error: machine.error });
        let parsedReply: WorkReplyRequest;
        try {
          parsedReply = parseWorkReplyRequest(body);
        } catch (err) {
          return this.sendJson(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid work reply",
          });
        }
        const { roomId, callerBotId, callerUuid, workId, attemptId, phase, text, remoteWorkId } = parsedReply;
        const caller = this.resolveWorkEndpoint(machine.hostId, callerBotId, callerUuid);
        if (!caller.ok) return this.sendJson(res, caller.status, { ok: false, error: caller.error });
        if (caller.private !== false) {
          return this.sendJson(res, 403, { ok: false, error: "Caller bot must not be private" });
        }
        if (remoteWorkId) {
          const evident = this.workMailbox.hasRoomReplyEvidence({
            workId,
            attemptId,
            phase,
            callerHost: machine.hostId,
            callerBotId,
            callerUuid,
          });
          if (!evident) {
            return this.sendJson(res, 409, { ok: false, error: "No matching reverse work event for this attempt" });
          }
        }
        try {
          this.db.exec("BEGIN IMMEDIATE");
          const room = roomStore.getRoom(this.db, roomId);
          if (!room) {
            this.db.exec("ROLLBACK");
            return this.sendJson(res, 404, { ok: false, error: "Room not found" });
          }
          const member = callerBotId + "@" + machine.hostId;
          const isMember = room.members.some((m) => m.trim().toLowerCase() === member.toLowerCase());
          if (!isMember) {
            this.db.exec("ROLLBACK");
            return this.sendJson(res, 403, { ok: false, error: "Caller is not a member of the room" });
          }
          const existing = this.workMailbox.getRoomReplyReceipt({
            hostId: machine.hostId,
            callerUuid,
            workId,
            attemptId,
            phase,
          });
          if (existing) {
            if (existing.roomId !== roomId || existing.text !== text) {
              this.db.exec("ROLLBACK");
              return this.sendJson(res, 409, { ok: false, error: "Work reply conflicts with existing receipt" });
            }
            this.db.exec("COMMIT");
            return this.sendJson(res, 200, { ok: true, seq: existing.seq });
          }
          const appended = roomStore.appendMessage(this.db, roomId, {
            sender: member,
            senderName: callerBotId,
            senderHost: machine.hostId,
            role: "assistant",
            text,
          });
          this.workMailbox.storeRoomReplyReceipt({
            hostId: machine.hostId,
            callerUuid,
            workId,
            attemptId,
            phase,
            roomId,
            text,
            seq: appended.seq,
          });
          this.db.exec("COMMIT");
          this.notifyRoomMessage(roomId, appended);
          return this.sendJson(res, 200, { ok: true, seq: appended.seq });
        } catch (err) {
          if (this.db.isTransaction) this.db.exec("ROLLBACK");
          throw err;
        }
      }

      if (method === "POST" && url.pathname === "/v1/hosts/heartbeat") {
        const body = await readJsonBody(req);
        const hostId = String(body.host_id || "").trim().toLowerCase();
        if (auth.role === "machine" && auth.hostId !== hostId) {
          return this.sendJson(res, 403, {
            ok: false,
            error: `Machine token for "${auth.hostId}" cannot heartbeat as "${hostId}"`,
          });
        }
        if (this.isMachineRevoked(hostId)) {
          return this.sendJson(res, 403, { ok: false, error: `Machine "${hostId}" has been revoked` });
        }
        const result = this.recordHeartbeat({
          hostId,
          hostname: typeof body.hostname === "string" ? body.hostname : undefined,
          ips: Array.isArray(body.ips) ? body.ips.map(String) : [],
          port:
            body.port === undefined || body.port === null || body.port === ""
              ? DEFAULT_HERDR_BRIDGE_PORT
              : Number(body.port),
          apiToken: String(body.api_token || ""),
          bots: Array.isArray(body.bots) ? (body.bots as HostBotSummary[]) : [],
          schedules: Array.isArray(body.schedules)
            ? (body.schedules as Array<Record<string, unknown>>)
            : [],
          version: typeof body.version === "string" ? body.version : null,
          remoteIp: req.socket.remoteAddress ?? null,
        });
        return this.sendJson(res, 200, {
          ok: true,
          host: result.host,
          mailbox: result.mailbox,
          butler: this.getActiveButler(),
          memory_rev: this.memoryStore.getMemoryRev(),
        });
      }

      if (method === "POST" && url.pathname === "/v1/peer/dispatch") {
        if (auth.role !== "machine") {
          return this.sendJson(res, 403, { ok: false, error: "Machine credential required" });
        }
        const body = await readJsonBody(req);
        const allowedTop = new Set(["target_host", "target_bot", "kind", "payload"]);
        for (const key of Object.keys(body)) {
          if (!allowedTop.has(key)) throw new ControlPlaneHttpError(400, `Unsupported dispatch field "${key}"`);
        }
        const kindRaw = body.kind;
        if (kindRaw !== "message" && kindRaw !== "hc_event") {
          throw new ControlPlaneHttpError(400, 'kind must be "message" or "hc_event"');
        }
        if (typeof body.target_host !== "string" || !body.target_host.trim()) {
          throw new ControlPlaneHttpError(400, "target_host is required");
        }
        if (typeof body.target_bot !== "string" || !body.target_bot.trim()) {
          throw new ControlPlaneHttpError(400, "target_bot is required");
        }
        if (!isRecordObject(body.payload)) {
          throw new ControlPlaneHttpError(400, "payload must be an object");
        }
        const prepared = this.preparePeerDispatch(auth, {
          kind: kindRaw,
          targetHost: body.target_host,
          targetBot: body.target_bot,
          rawPayload: body.payload,
        });
        if (!prepared.host.online) {
          const entry = this.enqueueMailbox({
            targetHost: prepared.targetHost,
            targetBot: prepared.targetBotId,
            kind: "peer_send",
            payload: prepared.mailboxPayload,
          });
          return this.sendJson(res, 202, { ok: true, queued: true, id: entry.id });
        }
        if (!prepared.host.preferredIp || !prepared.host.apiToken) {
          return this.sendJson(res, 503, {
            ok: false,
            error: `Host "${prepared.targetHost}" is online without a reachable endpoint`,
          });
        }
        try {
          const result = await callHostTcpRpc<Record<string, unknown>>({
            host: prepared.host.preferredIp,
            port: prepared.host.port,
            token: prepared.host.apiToken,
            method: prepared.rpcMethod,
            params: prepared.params,
            timeoutMs: 120_000,
          });
          return this.sendJson(res, 200, { ok: true, result });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof HostRpcCallError && err.kind === "rejected") {
            return this.sendJson(res, 502, {
              ok: false,
              error: message,
              delivered: false,
              rejected: true,
            });
          }
          const timedOut = err instanceof HostRpcCallError ? err.kind === "timeout" : /timeout/i.test(message);
          return this.sendJson(res, timedOut ? 504 : 502, {
            ok: false,
            error: message,
            result_unknown: true,
          });
        }
      }

      if (method === "GET" && url.pathname === "/v1/memory/sync") {
        return this.sendJson(res, 200, {
          ok: true,
          ...this.memoryStore.buildSyncPayload(),
        });
      }

      if (method === "GET" && url.pathname === "/v1/memory/proposals") {
        const statusParam = String(url.searchParams.get("status") || "pending");
        const status =
          statusParam === "approved" || statusParam === "rejected" || statusParam === "all"
            ? statusParam
            : "pending";
        return this.sendJson(res, 200, {
          ok: true,
          rev: this.memoryStore.getMemoryRev(),
          proposals: this.memoryStore.listProposals(status),
        });
      }

      if (method === "POST" && url.pathname === "/v1/memory/proposals") {
        const body = await readJsonBody(req);
        const fromBot = String(body.from_bot || (auth.role === "machine" ? auth.hostId : "owner")).trim();
        const resProp = this.memoryStore.submitProposal({
          fromBot,
          targetScope: String(body.target_scope || body.scope || "fleet"),
          action: (body.action === "replace" || body.action === "forget" ? body.action : "add"),
          topic: typeof body.topic === "string" ? body.topic : "",
          text: String(body.text || ""),
          matchText: typeof body.match_text === "string" ? body.match_text : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        return this.sendJson(res, 201, {
          ok: true,
          rev: this.memoryStore.getMemoryRev(),
          ...resProp,
        });
      }

      const propDecisionMatch = url.pathname.match(/^\/v1\/memory\/proposals\/([^/]+)\/(approve|reject)$/);
      if (propDecisionMatch && method === "POST") {
        const propId = decodeURIComponent(propDecisionMatch[1]!);
        const decision = propDecisionMatch[2] as "approve" | "reject";
        const body = await readJsonBody(req);
        const authority = this.authorizeChiefWrite(req, auth);
        if (!authority.ok) return this.sendJson(res, authority.status, { ok: false, error: authority.error });
        const reviewed = this.memoryStore.reviewProposal(
          propId,
          decision,
          authority.actor,
          typeof body.reason === "string" ? body.reason : undefined,
        );
        return this.sendJson(res, reviewed.ok ? 200 : 400, reviewed);
      }

      if (method === "POST" && url.pathname === "/v1/memory/mutate") {
        const body = await readJsonBody(req);
        const authority = this.authorizeChiefWrite(req, auth);
        if (!authority.ok) return this.sendJson(res, authority.status, { ok: false, error: authority.error });
        const result = this.memoryStore.mutate({
          action: String(body.action || "add") as MutateSharedMemoryInput["action"],
          scope: typeof body.scope === "string" ? body.scope : undefined,
          id: typeof body.id === "string" ? body.id : undefined,
          match: typeof body.match === "string" ? body.match : undefined,
          topic: typeof body.topic === "string" ? body.topic : undefined,
          text: typeof body.text === "string" ? body.text : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
          until: typeof body.until === "string" || typeof body.until === "number" ? body.until : undefined,
          actor: authority.actor,
        });
        return this.sendJson(res, result.ok ? 200 : 400, result);
      }

      const botMemMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/memory$/);
      if (botMemMatch && (method === "GET" || method === "POST")) {
        const addr = decodeURIComponent(botMemMatch[1]!);
        const body = method === "POST" ? await readJsonBody(req) : {};
        const authority = this.authorizeChiefWrite(req, auth);
        if (!authority.ok) return this.sendJson(res, authority.status, { ok: false, error: authority.error });
        const parsedAddr = parseBotAddress(addr, "");
        if (!parsedAddr.botId || !parsedAddr.hostId) {
          throw new ControlPlaneHttpError(400, "Target address must be <bot>@<host>");
        }
        const target = this.resolveRegisteredBot(parsedAddr.hostId, parsedAddr.botId);
        if ("error" in target) {
          const status = target.error.startsWith("Ambiguous") ? 409 : 404;
          throw new ControlPlaneHttpError(status, target.error);
        }
        if (method === "POST") {
          const conflictFields = ["bot_id", "bot_uuid", "expected_bot_uuid"] as const;
          for (const field of conflictFields) {
            const value = body[field];
            if (value === undefined) continue;
            if (typeof value !== "string") {
              throw new ControlPlaneHttpError(409, `payload.${field} does not match target bot`);
            }
            if (field === "bot_id" && value.trim().toLowerCase() !== target.botId.toLowerCase()) {
              throw new ControlPlaneHttpError(409, "payload.bot_id does not match target bot");
            }
            if ((field === "bot_uuid" || field === "expected_bot_uuid") && value.trim() !== target.uuid) {
              throw new ControlPlaneHttpError(409, `payload.${field} does not match target bot`);
            }
          }
        }
        const host = target.host;
        if (!host.online || !host.preferredIp || !host.apiToken) {
          return this.sendJson(res, 503, { ok: false, error: `Host "${parsedAddr.hostId}" is offline` });
        }
        const rpcMethod = method === "GET" ? "peer.memory_inspect" : "peer.memory_mutate";
        const params =
          method === "POST"
            ? { ...body, bot_id: target.botId, bot_uuid: target.uuid, actor: authority.actor }
            : { bot_id: target.botId, bot_uuid: target.uuid };
        const proxied = await callHostTcpRpc<Record<string, unknown>>({
          host: host.preferredIp,
          port: host.port,
          token: host.apiToken,
          method: rpcMethod,
          params,
          timeoutMs: 15_000,
        });
        return this.sendJson(res, 200, { ok: true, ...(proxied ?? {}) });
      }

      if (method === "GET" && url.pathname === "/v1/fleet") {
        return this.sendJson(res, 200, this.buildFleetSnapshot());
      }

      if (method === "GET" && url.pathname === "/v1/fleet/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`event: fleet.snapshot\ndata: ${JSON.stringify(this.buildFleetSnapshot())}\n\n`);
        this.sseClients.add(res);
        req.on("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }

      if (method === "GET" && url.pathname === "/v1/rooms") {
        return this.sendJson(res, 200, { ok: true, rooms: this.listRooms() });
      }

      if (method === "POST" && url.pathname === "/v1/rooms") {
        const body = await readJsonBody(req);
        const room = this.createRoom(body);
        return this.sendJson(res, 201, {
          ok: true,
          room,
          anchor_host: process.env.MEGREZ_CP_HOST_ID?.trim() || "control-plane",
          tcp_addr: this.tcpPort > 0 ? `${this.advertiseHost}:${this.tcpPort}` : null,
        });
      }

      const roomMatch = url.pathname.match(/^\/v1\/rooms\/([^/]+)(\/messages)?$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]!);
        const isMessages = Boolean(roomMatch[2]);
        if (!isMessages && method === "PATCH") {
          if (auth.role !== "owner") return this.sendJson(res, 403, { error: "Owner required" });
          const room = this.updateRoom(roomId, await readJsonBody(req));
          return this.sendJson(res, 200, { ok: true, room });
        }
        if (!isMessages && method === "DELETE") {
          const deleted = this.deleteRoom(roomId);
          return this.sendJson(res, 200, { ok: true, deleted });
        }
        if (isMessages && method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 80);
          return this.sendJson(res, 200, { ok: true, messages: this.listRoomMessages(roomId, limit) });
        }
        if (isMessages && method === "POST") {
          const body = await readJsonBody(req);
          const result = await this.postToRoom(roomId, {
            text: String(body.text || ""),
            sender: typeof body.sender === "string" ? body.sender : "owner",
            senderName: typeof body.sender_name === "string" ? body.sender_name : "Owner",
            targets: Array.isArray(body.targets) ? body.targets.map(String) : undefined,
            wait: Boolean(body.wait),
          });
          return this.sendJson(res, 200, { ok: true, ...result });
        }
      }

      const botTurnMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/turn$/);
      if (botTurnMatch && method === "POST") {
        if (auth.role !== "owner") {
          return this.sendJson(res, 403, { ok: false, error: "Owner credential required" });
        }
        const addr = decodeURIComponent(botTurnMatch[1]!);
        const body = await readJsonBody(req);
        if (body.bot_uuid !== undefined && typeof body.bot_uuid !== "string") {
          throw new ControlPlaneHttpError(400, "bot_uuid must be a string");
        }
        const result = await this.sendBotTurn(
          addr,
          String(body.text || ""),
          typeof body.bot_uuid === "string" ? body.bot_uuid : undefined,
        );
        return this.sendJson(res, 200, result);
      }

      if (method === "POST" && url.pathname === "/v1/mailbox/send") {
        const body = await readJsonBody(req);
        const allowedTop = new Set(["target_host", "target_bot", "kind", "payload", "from", "text"]);
        for (const key of Object.keys(body)) {
          if (!allowedTop.has(key)) throw new ControlPlaneHttpError(400, `Unsupported mailbox send field "${key}"`);
        }
        if (typeof body.target_host !== "string" || !body.target_host.trim()) {
          throw new ControlPlaneHttpError(400, "target_host is required");
        }
        if (typeof body.target_bot !== "string" || !body.target_bot.trim()) {
          throw new ControlPlaneHttpError(400, "target_bot is required");
        }
        const bodyKind = body.kind;
        if (bodyKind === "room_turn") {
          throw new ControlPlaneHttpError(400, "Send group messages through the room");
        }
        if (bodyKind !== undefined && typeof bodyKind !== "string") {
          throw new ControlPlaneHttpError(400, "Invalid kind");
        }
        if (bodyKind !== undefined && bodyKind !== "peer_send" && bodyKind !== "message" && bodyKind !== "hc_event") {
          throw new ControlPlaneHttpError(400, `Unsupported mailbox kind "${bodyKind}"`);
        }
        let kind: PeerDispatchKind;
        let rawPayload: Record<string, unknown>;
        if (isRecordObject(body.payload)) {
          if (body.from !== undefined || body.text !== undefined) {
            throw new ControlPlaneHttpError(400, "Use either payload or top-level from/text");
          }
          rawPayload = body.payload;
          if (bodyKind === "message" || bodyKind === "hc_event") {
            kind = bodyKind;
          } else {
            const payloadKind = rawPayload.kind;
            if (payloadKind === "hc_event") kind = "hc_event";
            else if (payloadKind === undefined || payloadKind === "message") kind = "message";
            else throw new ControlPlaneHttpError(400, "Invalid payload.kind");
          }
        } else {
          if (body.payload !== undefined) {
            throw new ControlPlaneHttpError(400, "payload must be an object");
          }
          if (bodyKind === "hc_event") {
            throw new ControlPlaneHttpError(400, "payload is required for hc_event");
          }
          if (bodyKind !== undefined && bodyKind !== "peer_send" && bodyKind !== "message") {
            throw new ControlPlaneHttpError(400, "Invalid kind");
          }
          kind = "message";
          rawPayload = { from: body.from, text: body.text };
        }
        const prepared = this.preparePeerDispatch(auth, {
          kind,
          targetHost: body.target_host,
          targetBot: body.target_bot,
          rawPayload,
        });
        const entry = this.enqueueMailbox({
          targetHost: prepared.targetHost,
          targetBot: prepared.targetBotId,
          kind: "peer_send",
          payload: prepared.mailboxPayload,
        });
        return this.sendJson(res, 201, { ok: true, entry });
      }

      if (method === "POST" && url.pathname === "/v1/mailbox/ack") {
        const body = await readJsonBody(req);
        const acked = this.ackMailbox(String(body.id || ""), {
          roomId: typeof body.room_id === "string" ? body.room_id : undefined,
          sender: typeof body.sender === "string" ? body.sender : undefined,
          senderName: typeof body.sender_name === "string" ? body.sender_name : undefined,
          senderHost: typeof body.sender_host === "string" ? body.sender_host : undefined,
          replyText: typeof body.reply_text === "string" ? body.reply_text : undefined,
          failed: body.failed === true,
        }, auth.role === "machine" ? auth.hostId : undefined);
        return this.sendJson(res, 200, { ok: true, acked });
      }

      return this.sendJson(res, 404, { ok: false, error: `Not found: ${method} ${url.pathname}` });
    } catch (err) {
      if (err instanceof ControlPlaneHttpError) {
        return this.sendJson(res, err.status, { ok: false, error: err.message });
      }
      return this.sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ── Herdr NDJSON JSON-RPC 2.0 TCP Server (Rooms & Fleet) ──

  private broadcastToRoom(roomId: string, method: string, params: Record<string, unknown>): void {
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const c of this.tcpClients) {
      if (c.authed && c.roomId === roomId && !c.socket.destroyed) {
        try {
          c.socket.write(line);
        } catch {
          // ignore
        }
      }
    }
  }

  private broadcastFleetEvent(method: string, params: Record<string, unknown>): void {
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const c of this.tcpClients) {
      if (c.authed && !c.socket.destroyed) {
        try {
          c.socket.write(line);
        } catch {
          // ignore
        }
      }
    }
    this.sendFleetSse(method, params);
  }

  private sendFleetSse(method: string, params: Record<string, unknown>) {
    if (this.sseClients.size > 0) {
      const sseFrame = `event: ${method}\ndata: ${JSON.stringify(params)}\n\n`;
      for (const res of this.sseClients) {
        if (res.writableEnded || res.destroyed) {
          this.sseClients.delete(res);
          continue;
        }
        try {
          res.write(sseFrame);
        } catch {
          this.sseClients.delete(res);
        }
      }
    }
  }

  private buildRoomSnapshot(roomId: string, limit = 80): Record<string, unknown> {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`Room "${roomId}" not found`);
    const messages = this.listRoomMessages(roomId, limit);
    return {
      session: {
        id: `room:${room.id}`,
        title: room.name,
        cwd: os.homedir(),
        created_at: room.createdAt,
        updated_at: room.updatedAt,
      },
      events: messages.map(roomMessageEvent),
      state: "idle",
      turn: 0,
      step: 0,
      has_more_before: false,
      queued_inputs: [],
      pending_interactions: [],
      config: { provider: null, model: `${room.members.length} bots`, reasoning_effort: null, approval_mode: "auto" },
      room,
    };
  }

  private handleTcpSocket(socket: net.Socket): void {
    const client: TcpClient = { socket, authed: false, owner: false, roomId: null };
    this.tcpClients.add(client);
    let buf = "";

    const writeMsg = (obj: Record<string, unknown>) => {
      if (!socket.destroyed) {
        try {
          socket.write(`${JSON.stringify(obj)}\n`);
        } catch {
          // ignore
        }
      }
    };

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const id = msg.id ?? null;
        const method = String(msg.method || "");
        const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
        void this.dispatchTcpRpc(client, method, params)
          .then((result) => {
            if (id !== null) writeMsg({ jsonrpc: "2.0", id, result });
          })
          .catch((err) => {
            if (id !== null) {
              writeMsg({
                jsonrpc: "2.0",
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            }
          });
      }
    });

    socket.on("close", () => this.tcpClients.delete(client));
    socket.on("error", () => this.tcpClients.delete(client));
  }

  private async dispatchTcpRpc(
    client: TcpClient,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "auth.hello") {
      const tok = typeof params.token === "string" ? params.token.trim() : "";
      const auth = this.authenticateToken(tok);
      if (!auth || auth.role === "revoked") {
        throw new Error("Invalid or revoked control-plane token");
      }
      client.authed = true;
      client.owner = auth.role === "owner";
      client.roomId = typeof params.room_id === "string" && params.room_id.trim() ? params.room_id.trim() : null;
      const includeSnapshot = Boolean(params.include_snapshot);
      return {
        ok: true,
        protocol: "megrez-control-plane",
        protocol_version: "2.0",
        pid: process.pid,
        room_id: client.roomId,
        session_id: client.roomId ? `room:${client.roomId}` : null,
        ...(includeSnapshot && client.roomId
          ? { snapshot: this.buildRoomSnapshot(client.roomId, Number(params.snapshot_limit ?? 80)) }
          : {}),
      };
    }
    if (!client.authed) throw new Error("Not authenticated");

    switch (method) {
      case "fleet.snapshot":
      case "fleet.subscribe":
        return this.buildFleetSnapshot();
      case "room.list":
        return { ok: true, rooms: this.listRooms() };
      case "room.create":
        return { ok: true, room: this.createRoom(params) };
      case "room.memory": {
        if (!client.owner) throw new Error("Owner required");
        const roomId = client.roomId || String(params.room_id || "");
        if (!this.getRoom(roomId)) throw new Error("Unknown room");
        return this.groupMemory.manage(roomId, params);
      }
      case "room.update": {
        if (!client.owner) throw new Error("Owner required");
        const roomId = client.roomId || String(params.room_id || "");
        return { ok: true, room: this.updateRoom(roomId, params) };
      }
      case "room.delete":
        return { ok: true, deleted: this.deleteRoom(String(params.room_id || "")) };
      case "room.history": {
        const rid = String(params.room_id || client.roomId || "");
        return { ok: true, messages: this.listRoomMessages(rid, Number(params.limit ?? 80)) };
      }
      case "room.post": {
        const rid = String(params.room_id || client.roomId || "");
        return this.postToRoom(rid, {
          text: String(params.text || ""),
          sender: typeof params.sender === "string" ? params.sender : "owner",
          senderName: typeof params.sender_name === "string" ? params.sender_name : "Owner",
          targets: Array.isArray(params.targets) ? params.targets.map(String) : undefined,
          wait: Boolean(params.wait),
        });
      }
      case "session.subscribe": {
        const rid = client.roomId || String(params.session_id || "").replace(/^room:/, "");
        return this.buildRoomSnapshot(rid, Number(params.limit ?? 80));
      }
      case "turn.submit": {
        const rid = client.roomId || String(params.session_id || "").replace(/^room:/, "");
        return this.postToRoom(rid, {
          text: String(params.text || ""),
          sender: "owner",
          senderName: "Owner",
          wait: false,
        });
      }
      case "capabilities.list":
        return {
          models: [],
          commands: [],
          skills: [],
          supports: { reasoning_effort: false, attachments: false, queue: false, bash: false },
        };
      default:
        throw new Error(`Unsupported control-plane RPC method: ${method}`);
    }
  }
}
