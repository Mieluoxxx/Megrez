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
  clusterToken?: string;
  advertiseHost?: string;
  /** Override host online TTL in ms (default: 65000). */
  hostOnlineTtlMs?: number;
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

export function ensureClusterToken(homeDir?: string): string {
  const dir = homeDir ? path.resolve(expandHomePath(homeDir)) : resolveMegrezHome();
  const tokenPath = path.join(dir, "cluster-token");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 16) return existing;
  }
  const token = randomBytes(32).toString("hex");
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
      () => finish(new Error(`RPC ${opts.method} timeout on ${opts.host}:${opts.port}`)),
      timeoutMs,
    );
    socket.once("error", (err) => finish(err));
    socket.once("close", () => {
      if (!settled) finish(new Error(`Socket closed before ${opts.method} response`));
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
          if (msg.error) return finish(new Error(msg.error.message || "auth.hello rejected"));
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

function renderMobileWebUiHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Megrez Fleet Control Plane</title>
<style>
  :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --fg:#e6edf3; --dim:#8b949e; --accent:#58a6ff; --ok:#3fb950; --err:#f85149; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif; background:var(--bg); color:var(--fg); height:100dvh; display:flex; flex-direction:column; }
  header { padding:12px 16px; border-bottom:1px solid var(--border); display:flex; align-items:center; justify-content:space-between; background:rgba(22,27,34,.88); backdrop-filter:blur(12px); }
  header h1 { font-size:16px; margin:0; display:flex; align-items:center; gap:8px; }
  .pill { font-size:11px; padding:2px 8px; border-radius:999px; background:rgba(63,185,80,.15); color:var(--ok); border:1px solid rgba(63,185,80,.35); }
  .layout { flex:1; min-height:0; display:grid; grid-template-columns:270px 1fr; }
  @media (max-width: 760px) { .layout { grid-template-columns:1fr; grid-template-rows:200px 1fr; } aside { border-right:none; border-bottom:1px solid var(--border); } }
  aside { border-right:1px solid var(--border); overflow-y:auto; padding:10px; display:flex; flex-direction:column; gap:8px; }
  .sec { font-size:11px; color:var(--dim); padding:4px 6px; display:flex; justify-content:space-between; align-items:center; }
  .item { padding:8px 10px; border-radius:9px; cursor:pointer; display:flex; justify-content:space-between; align-items:center; gap:8px; border:1px solid transparent; }
  .item:hover { background:#1f252e; }
  .item.active { background:rgba(88,166,255,.14); border-color:rgba(88,166,255,.4); }
  .sub { font-size:11px; color:var(--dim); }
  .dot { width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; }
  .dot.off { background:var(--dim); }
  main { display:flex; flex-direction:column; min-height:0; }
  #chat-head { padding:10px 16px; border-bottom:1px solid var(--border); font-weight:600; display:flex; justify-content:space-between; align-items:center; }
  #msgs { flex:1; overflow-y:auto; padding:14px 16px; display:flex; flex-direction:column; gap:10px; }
  .msg { max-width:85%; padding:10px 13px; border-radius:12px; line-height:1.5; white-space:pre-wrap; word-break:break-word; font-size:14px; }
  .msg.user { align-self:flex-end; background:#1f6feb; color:#fff; }
  .msg.bot { align-self:flex-start; background:var(--card); border:1px solid var(--border); }
  .msg .meta { font-size:11px; color:var(--dim); margin-bottom:4px; }
  form { padding:10px 14px; border-top:1px solid var(--border); display:flex; gap:8px; background:var(--card); }
  input, button { font:inherit; border-radius:9px; border:1px solid var(--border); background:var(--bg); color:var(--fg); padding:9px 12px; }
  input { flex:1; min-width:0; }
  button { cursor:pointer; background:var(--accent); color:#0b0f14; font-weight:600; border:none; }
  button.ghost { background:transparent; color:var(--dim); border:1px solid var(--border); padding:4px 9px; font-size:12px; }
  #auth { position:fixed; inset:0; background:rgba(13,17,23,.94); display:none; align-items:center; justify-content:center; padding:20px; }
  #auth .box { width:100%; max-width:380px; background:var(--card); border:1px solid var(--border); border-radius:14px; padding:20px; display:flex; flex-direction:column; gap:12px; }
</style>
</head>
<body>
<header>
  <h1>Megrez Fleet <span id="stat" class="pill">连接中…</span></h1>
  <div style="display:flex;gap:8px;">
    <button class="ghost" id="btn-room">+ 拉群</button>
    <button class="ghost" id="btn-refresh">刷新</button>
  </div>
</header>
<div class="layout">
  <aside id="sidebar"></aside>
  <main>
    <div id="chat-head"><span id="chat-title">选择一个 Bot 或跨机群组</span><span id="chat-sub" class="sub"></span></div>
    <div id="msgs"></div>
    <form id="send-form"><input id="send-input" placeholder="输入消息…（群聊可用 @bot 点名）" autocomplete="off"><button type="submit">发送</button></form>
  </main>
</div>
<div id="auth"><div class="box">
  <h3 style="margin:0;">输入 Cluster Token</h3>
  <div class="sub">Token 位于服务器 ~/.megrez/cluster-token</div>
  <input id="tok-input" type="password" placeholder="粘贴 64 位 hex token">
  <button id="tok-save">登录控制台</button>
</div></div>
<script>
let token = localStorage.getItem("megrez_cp_token") || "";
let fleet = { hosts:[], bots:[], rooms:[] };
let active = null; // { kind:"bot"|"room", id, name, sub }
const localHistory = new Map();

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type":"application/json", "authorization":"Bearer " + token, ...(opts.headers || {}) },
  });
  if (res.status === 401) { document.getElementById("auth").style.display = "flex"; throw new Error("Unauthorized"); }
  return res.json();
}

function renderSidebar() {
  const el = document.getElementById("sidebar");
  const onlineHosts = (fleet.hosts || []).filter(h => h.online).length;
  document.getElementById("stat").textContent = onlineHosts + "/" + (fleet.hosts || []).length + " 节点在线";
  let html = '<div class="sec"><span>自治 Bot (' + (fleet.bots||[]).length + ')</span></div>';
  for (const b of (fleet.bots || [])) {
    const key = b.address || (b.id + "@" + b.host);
    const on = active && active.kind === "bot" && active.id === key;
    html += '<div class="item ' + (on ? "active" : "") + '" data-kind="bot" data-id="' + key + '"><div><div>' + b.name + '</div><div class="sub">' + key + '</div></div><span class="dot ' + (b.status === "offline" ? "off" : "") + '"></span></div>';
  }
  html += '<div class="sec" style="margin-top:8px;"><span>跨机群组 (' + (fleet.rooms||[]).length + ')</span></div>';
  for (const r of (fleet.rooms || [])) {
    const on = active && active.kind === "room" && active.id === r.id;
    html += '<div class="item ' + (on ? "active" : "") + '" data-kind="room" data-id="' + r.id + '"><div><div># ' + r.name + '</div><div class="sub">' + (r.members||[]).join(", ") + '</div></div></div>';
  }
  el.innerHTML = html;
  for (const node of el.querySelectorAll(".item")) {
    node.onclick = () => selectItem(node.dataset.kind, node.dataset.id);
  }
}

async function selectItem(kind, id) {
  if (kind === "bot") {
    const b = fleet.bots.find(x => (x.address || (x.id + "@" + x.host)) === id);
    if (!b) return;
    active = { kind:"bot", id, name:b.name, sub:id + " · " + (b.tcp_addr || "offline") };
  } else {
    const r = fleet.rooms.find(x => x.id === id);
    if (!r) return;
    active = { kind:"room", id, name:"# " + r.name, sub:(r.members||[]).join(" · ") };
  }
  document.getElementById("chat-title").textContent = active.name;
  document.getElementById("chat-sub").textContent = active.sub;
  renderSidebar();
  await renderMessages();
}

async function renderMessages() {
  const box = document.getElementById("msgs");
  if (!active) { box.innerHTML = ""; return; }
  let list = [];
  if (active.kind === "room") {
    const res = await api("/v1/rooms/" + encodeURIComponent(active.id) + "/messages");
    list = (res.messages || []).map(m => ({ role: m.role === "user" ? "user" : "bot", meta: m.senderName + " (" + m.sender + ")", text: m.text }));
  } else {
    list = localHistory.get(active.id) || [];
  }
  box.innerHTML = list.map(m => '<div class="msg ' + m.role + '">' + (m.meta ? '<div class="meta">' + m.meta + '</div>' : '') + m.text.replace(/</g, "&lt;") + '</div>').join("");
  box.scrollTop = box.scrollHeight;
}

async function refresh() {
  try {
    fleet = await api("/v1/fleet");
    document.getElementById("auth").style.display = "none";
    renderSidebar();
    if (!active && fleet.bots && fleet.bots.length) {
      const chief = fleet.bots.find(b => b.id === "chief") || fleet.bots[0];
      selectItem("bot", chief.address || (chief.id + "@" + chief.host));
    } else if (active && active.kind === "room") {
      await renderMessages();
    }
  } catch (e) {}
}

document.getElementById("send-form").onsubmit = async (e) => {
  e.preventDefault();
  const inp = document.getElementById("send-input");
  const text = inp.value.trim();
  if (!text || !active) return;
  inp.value = "";
  if (active.kind === "room") {
    await api("/v1/rooms/" + encodeURIComponent(active.id) + "/messages", { method:"POST", body:JSON.stringify({ text, wait:true }) });
    await renderMessages();
  } else {
    const hist = localHistory.get(active.id) || [];
    hist.push({ role:"user", text });
    localHistory.set(active.id, hist);
    await renderMessages();
    const res = await api("/v1/bots/" + encodeURIComponent(active.id) + "/turn", { method:"POST", body:JSON.stringify({ text }) });
    hist.push({ role:"bot", meta: active.id, text: res.reply || res.error || (res.queued ? "[宿主离线，已写入云端邮箱待上线投递]" : "(空回复)") });
    await renderMessages();
  }
};

document.getElementById("btn-room").onclick = async () => {
  const name = prompt("输入新群组名称：");
  if (!name) return;
  const allAddrs = (fleet.bots || []).map(b => b.address || (b.id + "@" + b.host)).join(",");
  const membersRaw = prompt("输入成员地址（逗号分隔）：", allAddrs);
  if (!membersRaw) return;
  const members = membersRaw.split(",").map(s => s.trim()).filter(Boolean);
  const res = await api("/v1/rooms", { method:"POST", body:JSON.stringify({ name, members }) });
  await refresh();
  if (res.room && res.room.id) selectItem("room", res.room.id);
};

document.getElementById("btn-refresh").onclick = refresh;
document.getElementById("tok-save").onclick = () => {
  token = document.getElementById("tok-input").value.trim();
  localStorage.setItem("megrez_cp_token", token);
  refresh();
};

if (!token) document.getElementById("auth").style.display = "flex";
else refresh();
setInterval(refresh, 15000);
</script>
</body>
</html>`;
}

/**
 * Ultra-thin Cloud Control Plane (`megrez-control-plane`).
 * Designed to run 24/7 on a lightweight high-bandwidth VPS (e.g. 2c2g `control-plane`)
 * using <40MB RAM while autonomous Megrez hosts run their own Bots locally.
 */
export class MegrezControlPlane {
  readonly homeDir: string;
  clusterToken: string;
  ownerToken: string;
  readonly httpBind: string;
  readonly httpPort: number;
  readonly tcpBind: string;
  readonly tcpPort: number;
  readonly advertiseHost: string;

  private readonly db: DatabaseSync;
  readonly groupMemory: GroupMemory;
  readonly memoryStore: ControlPlaneMemoryStore;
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
    this.clusterToken = opts.clusterToken?.trim() || ensureClusterToken(this.homeDir);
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
    `);
    ensureStewardColumn(this.db, "cp_rooms");
    this.ensureDefaultButler();
    this.memoryStore = new ControlPlaneMemoryStore(this.db);
  }

  private ensureDefaultButler(): void {
    const existing = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'active_butler'").get() as
      | { value?: string }
      | undefined;
    const now = Date.now();
    if (!existing?.value) {
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('active_butler', ?, ?)")
        .run(process.env.MEGREZ_DEFAULT_BUTLER?.trim() || "chief@primary", now);
    }
    const epoch = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'butler_epoch'").get() as
      | { value?: string }
      | undefined;
    if (!epoch?.value) {
      this.db
        .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('butler_epoch', '1', ?)")
        .run(now);
    }
  }

  getActiveButler(): { address: string; epoch: number } {
    const addrRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'active_butler'").get() as
      | { value?: string }
      | undefined;
    const epochRow = this.db.prepare("SELECT value FROM cp_meta WHERE key = 'butler_epoch'").get() as
      | { value?: string }
      | undefined;
    return {
      address: addrRow?.value || process.env.MEGREZ_DEFAULT_BUTLER?.trim() || "chief@primary",
      epoch: Number(epochRow?.value || 1),
    };
  }

  setActiveButler(address: string): { address: string; epoch: number } {
    const clean = address.trim();
    if (!clean || !clean.includes("@")) {
      throw new Error('Butler address must be canonical "<bot>@<host>" (e.g. chief@host-a)');
    }
    const cur = this.getActiveButler();
    const nextEpoch = cur.epoch + 1;
    const now = Date.now();
    this.db
      .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('active_butler', ?, ?)")
      .run(clean, now);
    this.db
      .prepare("INSERT OR REPLACE INTO cp_meta (key, value, updated_at) VALUES ('butler_epoch', ?, ?)")
      .run(String(nextEpoch), now);
    return { address: clean, epoch: nextEpoch };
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
    const res = this.db
      .prepare("UPDATE cp_machines SET revoked = 1, revoked_at = ? WHERE host_id = ?")
      .run(now, clean);
    this.db.prepare("DELETE FROM cp_hosts WHERE host_id = ?").run(clean);
    this.cancelHostExpiry(clean);
    return Number(res.changes ?? 0) > 0;
  }

  isMachineRevoked(hostId: string): boolean {
    const row = this.db
      .prepare("SELECT revoked FROM cp_machines WHERE host_id = ?")
      .get(hostId.trim().toLowerCase()) as { revoked?: number } | undefined;
    return row?.revoked === 1;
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
    // Also retire legacy shared cluster-token on owner rotation so leaked credentials cannot persist.
    this.clusterToken = next;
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
    const remoteIpClean = input.remoteIp ? input.remoteIp.replace(/^::ffff:/, "") : null;
    const isSelfIp = (ip: string) =>
      ip === "127.0.0.1" || ip === this.advertiseHost || ip === this.httpBind || ip === this.tcpBind;
    const ips = Array.from(
      new Set([
        ...(Array.isArray(input.ips) ? input.ips.filter((x) => typeof x === "string" && x && !isSelfIp(x)) : []),
        ...(remoteIpClean && !isSelfIp(remoteIpClean) ? [remoteIpClean] : []),
      ]),
    );
    const port = Number(input.port || DEFAULT_HERDR_BRIDGE_PORT);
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
      port: Number(row.port || DEFAULT_HERDR_BRIDGE_PORT),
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

  async sendBotTurn(address: string, text: string): Promise<{ ok: boolean; reply?: string; queued?: boolean; error?: string }> {
    const { botId, hostId } = parseBotAddress(address, "");
    const host = this.getHost(hostId);
    if (!host || !host.online || !host.preferredIp || !host.apiToken) {
      this.enqueueMailbox({
        targetHost: hostId,
        targetBot: botId,
        kind: "peer_send",
        payload: { bot_id: botId, from: "owner@control-plane", text },
      });
      return { ok: true, queued: true };
    }
    const res = await callHostTcpRpc<{ text?: string; error?: string }>({
      host: host.preferredIp,
      port: host.port,
      token: host.apiToken,
      method: "peer.send_message",
      params: { bot_id: botId, from: "owner@control-plane", text },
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
        const isButler = address === butler.address;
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
          rpc_token: h.apiToken,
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
    const chiefBot =
      bots.find((b) => b.address === butler.address)
      ?? bots.find((b) => b.rank === "chief")
      ?? bots[0];
    return {
      mode: "autonomous-megrez",
      control_plane: {
        http_addr: `${this.advertiseHost}:${this.httpPort}`,
        tcp_addr: roomTcpAddr,
        online: true,
      },
      butler,
      chief: chiefBot?.id ?? butler.address.split("@")[0] ?? "chief",
      chief_address: chiefBot?.address ?? butler.address,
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
        token: h.apiToken,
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
        rpc_token: this.ownerToken,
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
    if (tokenEquals(this.ownerToken, tok) || tokenEquals(this.clusterToken, tok)) {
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

    if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      const html = renderMobileWebUiHtml();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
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
          const hostId = String(body.host_id || "").trim().toLowerCase();
          const revoked = this.revokeMachine(hostId);
          return this.sendJson(res, 200, { ok: true, host_id: hostId, revoked });
        }
        if (method === "POST" && url.pathname === "/v1/cp/butler") {
          const body = await readJsonBody(req);
          const butler = this.setActiveButler(String(body.address || ""));
          return this.sendJson(res, 200, { ok: true, butler });
        }
        if (method === "POST" && url.pathname === "/v1/cp/rotate-owner") {
          const ownerToken = this.rotateOwnerToken();
          return this.sendJson(res, 200, { ok: true, owner_token: ownerToken });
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
          port: Number(body.port || DEFAULT_HERDR_BRIDGE_PORT),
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

      // ── L1 Global Memory (owner / fleet) & Proposals ──
      const canWriteGlobalMemory = (): boolean => {
        if (auth.role === "owner") return true;
        if (auth.role === "machine") {
          const butler = this.getActiveButler();
          const butlerHost = parseBotAddress(butler.address, "").hostId.toLowerCase();
          return Boolean(butlerHost && auth.hostId === butlerHost);
        }
        return false;
      };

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
        if (!canWriteGlobalMemory()) {
          return this.sendJson(res, 403, { ok: false, error: "Only Chief or Owner may review global memory proposals" });
        }
        const propId = decodeURIComponent(propDecisionMatch[1]!);
        const decision = propDecisionMatch[2] as "approve" | "reject";
        const body = await readJsonBody(req);
        const reviewer = String(body.reviewer || (auth.role === "owner" ? "owner" : this.getActiveButler().address));
        const reviewed = this.memoryStore.reviewProposal(
          propId,
          decision,
          reviewer,
          typeof body.reason === "string" ? body.reason : undefined,
        );
        return this.sendJson(res, reviewed.ok ? 200 : 400, reviewed);
      }

      if (method === "POST" && url.pathname === "/v1/memory/mutate") {
        if (!canWriteGlobalMemory()) {
          return this.sendJson(res, 403, { ok: false, error: "Only Chief or Owner may mutate L1 global memory directly; submit a proposal instead" });
        }
        const body = await readJsonBody(req);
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
          actor: typeof body.actor === "string" ? body.actor : (auth.role === "owner" ? "owner" : this.getActiveButler().address),
        });
        return this.sendJson(res, result.ok ? 200 : 400, result);
      }

      const botMemMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/memory$/);
      if (botMemMatch && (method === "GET" || method === "POST")) {
        if (!canWriteGlobalMemory()) {
          return this.sendJson(res, 403, { ok: false, error: "Only Chief or Owner may access remote bot memory" });
        }
        const addr = decodeURIComponent(botMemMatch[1]!);
        const { botId, hostId } = parseBotAddress(addr, "");
        const host = this.getHost(hostId);
        if (!host || !host.online || !host.preferredIp || !host.apiToken) {
          return this.sendJson(res, 503, { ok: false, error: `Host "${hostId}" is offline` });
        }
        const body = method === "POST" ? await readJsonBody(req) : {};
        const rpcMethod = method === "GET" ? "peer.memory_inspect" : "peer.memory_mutate";
        const proxied = await callHostTcpRpc<Record<string, unknown>>({
          host: host.preferredIp,
          port: host.port,
          token: host.apiToken,
          method: rpcMethod,
          params: { bot_id: botId, ...body },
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
          rpc_token: this.clusterToken,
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
        const addr = decodeURIComponent(botTurnMatch[1]!);
        const body = await readJsonBody(req);
        const result = await this.sendBotTurn(addr, String(body.text || ""));
        return this.sendJson(res, 200, result);
      }

      if (method === "POST" && url.pathname === "/v1/mailbox/send") {
        const body = await readJsonBody(req);
        const targetHost = String(body.target_host || "").trim().toLowerCase();
        const targetBot = String(body.target_bot || "chief").trim();
        if (!targetHost) throw new Error("target_host is required");
        if (body.kind === "room_turn") throw new Error("Send group messages through the room");
        const kind = "peer_send";
        const payload = (body.payload && typeof body.payload === "object" ? body.payload : {
          bot_id: targetBot,
          from: String(body.from || "peer"),
          text: String(body.text || ""),
        }) as Record<string, unknown>;
        const entry = this.enqueueMailbox({ targetHost, targetBot, kind, payload });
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
