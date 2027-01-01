import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { resolveMegrezHome } from "@megrez/core";

export interface ControlPlaneConfig {
  url: string;
  token: string;
  tcpHost?: string | null;
  tcpPort?: number | null;
}

interface LocalBridgeInfo {
  host_id: string;
  port: number;
  api_token: string;
  bind_host?: string;
}

interface FleetHostEntry {
  hostId: string;
  hostname?: string;
  online: boolean;
  preferredIp?: string | null;
  tcpAddr?: string | null;
  port: number;
  bots?: Array<Record<string, unknown>>;
}

interface FleetSnapshot {
  mode: string;
  control_plane: { url: string; tcp_addr?: string | null } | null;
  local_host: string | null;
  hosts: FleetHostEntry[];
  bots: Array<Record<string, unknown>>;
  rooms: Array<Record<string, unknown>>;
  schedules?: Array<Record<string, unknown>>;
  summary: {
    hosts_total: number;
    hosts_online: number;
    bots_total: number;
    bots_live: number;
    bots_working: number;
    rooms_total: number;
    unread_total: number;
  };
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function sanitizeDirectoryValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => sanitizeDirectoryValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (/token$/i.test(key) || key.toLowerCase() === "authorization") continue;
      out[key] = sanitizeDirectoryValue(entry);
    }
    return out as T;
  }
  return value;
}

export function readLocalBridgeInfo(): LocalBridgeInfo | null {
  const homeDir = resolveMegrezHome();
  const info = readJsonFile<Partial<LocalBridgeInfo>>(path.join(homeDir, "herdr-bridge.json"));
  if (!info?.host_id || !info?.port) return null;
  let token = typeof info.api_token === "string" ? info.api_token.trim() : "";
  if (!token) {
    try {
      const tokPath = path.join(homeDir, "api-token");
      if (existsSync(tokPath)) token = readFileSync(tokPath, "utf8").trim();
    } catch {
      // ignore unreadable token file
    }
  }
  return {
    host_id: info.host_id,
    port: Number(info.port),
    api_token: token,
    bind_host: info.bind_host,
  };
}

export function readControlPlaneConfig(): ControlPlaneConfig | null {
  const cfg = readJsonFile<{ url?: string; token?: string; tcpHost?: string; tcpPort?: number }>(
    path.join(resolveMegrezHome(), "control-plane.json"),
  );
  if (!cfg?.url || !cfg?.token) return null;
  return {
    url: cfg.url.replace(/\/+$/, ""),
    token: cfg.token,
    tcpHost: cfg.tcpHost ?? null,
    tcpPort: cfg.tcpPort ?? null,
  };
}

export async function callControlPlaneApi<T = Record<string, unknown>>(
  apiPath: string,
  opts: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  const cfg = readControlPlaneConfig();
  if (!cfg) throw new Error("Control plane not configured (~/.megrez/control-plane.json missing)");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 6_000);
  try {
    const res = await fetch(`${cfg.url}${apiPath}`, {
      method: opts.method ?? "GET",
      headers: {
        authorization: `Bearer ${cfg.token}`,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: ctrl.signal,
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(String(parsed.error ?? `Control plane HTTP ${res.status}`));
    }
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function callMegrezBridgeRpc<T = Record<string, unknown>>(opts: {
  host: string;
  port: number;
  token: string;
  botId?: string | null;
  roomId?: string | null;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<T> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: opts.host, port: opts.port });
    let buf = "";
    let authed = false;
    let settled = false;
    const finish = (err: Error | null, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val as T);
    };
    const timer = setTimeout(
      () => finish(new Error(`Megrez RPC timeout (${opts.method}) on ${opts.host}:${opts.port}`)),
      opts.timeoutMs ?? 20_000,
    );
    sock.once("error", (err) => finish(err));
    sock.once("close", () => {
      if (!settled) finish(new Error(`Megrez socket closed before ${opts.method} response`));
    });
    sock.once("connect", () => {
      const hello: Record<string, unknown> = { token: opts.token };
      if (opts.botId) hello.bot_id = opts.botId;
      if (opts.roomId) hello.room_id = opts.roomId;
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "auth.hello", params: hello })}\n`);
    });
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; error?: { message?: string }; result?: T };
        try {
          msg = JSON.parse(line) as { id?: number; error?: { message?: string }; result?: T };
        } catch {
          continue;
        }
        if (msg.id === 1 && !authed) {
          if (msg.error) return finish(new Error(msg.error.message || "auth.hello rejected"));
          authed = true;
          sock.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: opts.method, params: opts.params ?? {} })}\n`,
          );
        } else if (msg.id === 2) {
          if (msg.error) return finish(new Error(msg.error.message || `${opts.method} failed`));
          return finish(null, msg.result);
        }
      }
    });
  });
}

export async function fetchFleetSnapshot(): Promise<FleetSnapshot> {
  const local = readLocalBridgeInfo();
  const cpCfg = readControlPlaneConfig();

  if (cpCfg) {
    try {
      const raw = await callControlPlaneApi<{
        hosts?: Array<Record<string, unknown>>;
        bots?: Array<Record<string, unknown>>;
        rooms?: Array<Record<string, unknown>>;
        schedules?: Array<Record<string, unknown>>;
        summary?: Record<string, number>;
      }>("/v1/fleet", { timeoutMs: 4_000 });

      const rawHosts = sanitizeDirectoryValue(
        Array.isArray(raw.hosts) ? raw.hosts : [],
      ) as Array<Record<string, unknown>>;
      const rawBots = sanitizeDirectoryValue(
        Array.isArray(raw.bots) ? raw.bots : [],
      ) as Array<Record<string, unknown>>;
      const rawRooms = sanitizeDirectoryValue(
        Array.isArray(raw.rooms) ? raw.rooms : [],
      ) as Array<Record<string, unknown>>;
      const rawSchedules = sanitizeDirectoryValue(
        Array.isArray(raw.schedules) ? raw.schedules : [],
      ) as Array<Record<string, unknown>>;

      const hosts: FleetHostEntry[] = rawHosts.map((h) => {
        const hostId = String(h.hostId ?? h.host_id ?? "");
        const isLocal = Boolean(local && hostId === local.host_id);
        const port = Number(h.port ?? 7878);
        const ip = isLocal ? "127.0.0.1" : String(h.preferredIp ?? (Array.isArray(h.ips) ? h.ips[0] : "") ?? "");
        return {
          hostId,
          hostname: typeof h.hostname === "string" ? h.hostname : hostId,
          online: Boolean(h.online),
          preferredIp: ip || null,
          tcpAddr: ip ? `${ip}:${port}` : null,
          port,
          bots: Array.isArray(h.bots) ? (h.bots as Array<Record<string, unknown>>) : [],
        };
      });

      const bots = rawBots.map((b) => {
        const hostId = String(b.host ?? "");
        if (local && hostId === local.host_id) {
          return {
            ...b,
            tcp_addr: `127.0.0.1:${local.port}`,
          };
        }
        return b;
      });

      const rooms = rawRooms;
      const botsLive = bots.filter((b) => !b.offline && b.status !== "offline").length;
      const botsWorking = bots.filter((b) => b.status === "working").length;
      return {
        mode: "megrez-control-plane",
        control_plane: {
          url: cpCfg.url,
          tcp_addr: cpCfg.tcpHost && cpCfg.tcpPort ? `${cpCfg.tcpHost}:${cpCfg.tcpPort}` : null,
        },
        local_host: local?.host_id ?? os.hostname().split(".")[0] ?? null,
        hosts,
        bots,
        rooms,
        schedules: rawSchedules,
        summary: {
          hosts_total: hosts.length,
          hosts_online: hosts.filter((h) => h.online).length,
          bots_total: bots.length,
          bots_live: botsLive,
          bots_working: botsWorking,
          rooms_total: rooms.length,
          unread_total: Number(raw.summary?.unread_total ?? 0),
        },
      };
    } catch {
      // Fall back to local bridge if control plane is momentarily unreachable
    }
  }

  if (local) {
    const info = await callMegrezBridgeRpc<{
      host_id?: string;
      hostname?: string;
      port?: number;
      bots?: Array<Record<string, unknown>>;
      rooms?: Array<Record<string, unknown>>;
    }>({
      host: "127.0.0.1",
      port: local.port,
      token: local.api_token,
      method: "host.info",
      timeoutMs: 5_000,
    });
    const hostId = info.host_id || local.host_id;
    const tcpAddr = `127.0.0.1:${local.port}`;
    const bots = (info.bots ?? []).map((b) => ({
      id: b.id,
      uuid: typeof b.uuid === "string" ? b.uuid : null,
      address: `${b.id}@${hostId}`,
      name: b.name || b.id,
      role: b.role || "",
      rank: b.isMain ? "chief" : "sub",
      host: hostId,
      works: [hostId],
      runtime: "megrez",
      engine: b.engine ?? "mizar",
      cwd: b.cwd,
      protocol: b.engine === "agy" ? "agy-acp" : "megrez-lifeline",
      protocol_version: "2.0",
      model: b.model ?? null,
      tcp_addr: tcpAddr,
      direct_megrez: true,
      status: b.status === "working" ? "working" : "live",
      offline: false,
      inbox_unread: 0,
      outbox_unread: 0,
    }));
    return {
      mode: "megrez-local",
      control_plane: null,
      local_host: hostId,
      hosts: [
        {
          hostId,
          hostname: info.hostname || hostId,
          online: true,
          preferredIp: "127.0.0.1",
          tcpAddr,
          port: local.port,
          bots: sanitizeDirectoryValue(
            Array.isArray(info.bots) ? info.bots : [],
          ) as Array<Record<string, unknown>>,
        },
      ],
      bots,
      rooms: [],
      summary: {
        hosts_total: 1,
        hosts_online: 1,
        bots_total: bots.length,
        bots_live: bots.length,
        bots_working: bots.filter((b) => b.status === "working").length,
        rooms_total: 0,
        unread_total: 0,
      },
    };
  }

  throw new Error("Neither ~/.megrez/control-plane.json nor local ~/.megrez/herdr-bridge.json is available");
}

function parseKvArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (key === "json" || key === "all" || key === "help") {
          flags[key] = true;
        } else if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === "-h") {
      flags.help = true;
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function parseTargetRef(ref: string, explicitHost?: string): { botId: string; hostId?: string } {
  const trimmed = ref.trim();
  const at = trimmed.lastIndexOf("@");
  if (at > 0 && at < trimmed.length - 1) {
    return { botId: trimmed.slice(0, at), hostId: explicitHost || trimmed.slice(at + 1) };
  }
  return { botId: trimmed, hostId: explicitHost };
}

type HostEndpoint =
  | {
      transport: "local";
      hostId: string;
      host: string;
      port: number;
      token: string;
      botId?: string;
      botUuid?: string;
    }
  | {
      transport: "host-rpc";
      hostId: string;
      botId?: string;
      botUuid?: string;
    };

type BotEndpoint = HostEndpoint & { botId: string; botUuid: string };

const REMOTE_HOST_RPC_METHODS = new Set([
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

async function invokeHostRpc<T = Record<string, unknown>>(
  ep: HostEndpoint,
  method: string,
  params: Record<string, unknown> = {},
  opts?: { timeoutMs?: number },
): Promise<T> {
  const isManagedBot = method.startsWith("bot.") && method !== "bot.create";
  if (ep.transport === "local") {
    if (isManagedBot && (!ep.botId || !ep.botUuid)) {
      throw new Error(`Method "${method}" requires an explicit bot id and UUID`);
    }
    const requestParams = isManagedBot ? { ...params, expected_bot_uuid: ep.botUuid } : params;
    return callMegrezBridgeRpc<T>({
      host: ep.host,
      port: ep.port,
      token: ep.token,
      ...(ep.botId && method.startsWith("bot.") ? { botId: ep.botId } : {}),
      method,
      params: requestParams,
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }
  if (!REMOTE_HOST_RPC_METHODS.has(method)) {
    throw new Error(`Remote host RPC "${method}" is not permitted by Control Plane`);
  }
  if (isManagedBot && (!ep.botId || !ep.botUuid)) {
    throw new Error(`Remote ${method} requires an unambiguous bot id and UUID`);
  }
  if (!readControlPlaneConfig()) {
    throw new Error("Control plane not configured; Owner credential required for remote host management");
  }
  const body: Record<string, unknown> = {
    host_id: ep.hostId,
    method,
    params,
    ...(isManagedBot ? { bot_id: ep.botId, bot_uuid: ep.botUuid } : {}),
  };
  const res = await callControlPlaneApi<{ ok?: boolean; result?: T; error?: string }>("/v1/cp/host-rpc", {
    method: "POST",
    body,
    timeoutMs: opts?.timeoutMs ?? 90_000,
  });
  if (res.ok !== true || !Object.prototype.hasOwnProperty.call(res, "result")) {
    throw new Error(res.error || `Control Plane host RPC "${method}" failed`);
  }
  return res.result as T;
}

async function resolveHostEndpoint(hostId?: string): Promise<HostEndpoint> {
  const local = readLocalBridgeInfo();
  const cleanHost = hostId?.trim().toLowerCase();
  if (!cleanHost || (local && cleanHost === local.host_id.trim().toLowerCase())) {
    if (!local) throw new Error("Local bridge is not available; cannot manage the local host without ~/.megrez/herdr-bridge.json");
    return { transport: "local", hostId: local.host_id, host: "127.0.0.1", port: local.port, token: local.api_token };
  }
  return { transport: "host-rpc", hostId: cleanHost };
}

async function resolveBotTarget(ref: string, explicitHost?: string) {
  const parsed = parseTargetRef(ref, explicitHost);
  const local = readLocalBridgeInfo();
  if (parsed.hostId && local && parsed.hostId.trim().toLowerCase() === local.host_id.trim().toLowerCase()) {
    return { parsed, match: undefined };
  }
  const fleet = await fetchFleetSnapshot();
  let match: Record<string, unknown> | undefined;
  if (parsed.hostId) {
    const wantedHost = parsed.hostId.trim().toLowerCase();
    match = fleet.bots.find(
      (b) => String(b.id) === parsed.botId && String(b.host ?? "").trim().toLowerCase() === wantedHost,
    );
  } else {
    const candidates = fleet.bots.filter((b) => b.id === parsed.botId || b.address === parsed.botId);
    if (candidates.length === 1) {
      match = candidates[0];
    } else if (candidates.length > 1) {
      const addresses = candidates
        .map((b) => String(b.address ?? `${String(b.id)}@${String(b.host ?? "")}`))
        .join(", ");
      throw new Error(`Bot "${ref}" is ambiguous (${addresses}); use bot@host`);
    }
  }
  return { parsed, match };
}

async function resolveBotEndpoint(ref: string, explicitHost?: string): Promise<BotEndpoint> {
  return directBotEndpoint(await resolveBotTarget(ref, explicitHost));
}

async function directBotEndpoint({ parsed, match }: Awaited<ReturnType<typeof resolveBotTarget>>): Promise<BotEndpoint> {
  const local = readLocalBridgeInfo();
  const localHostId = local?.host_id.trim().toLowerCase();
  const hostId = (match
    ? String(match.host ?? parsed.hostId ?? "").trim()
    : parsed.hostId?.trim() ?? ""
  ).toLowerCase();
  if (!hostId || hostId === localHostId) {
    if (!local) throw new Error("Local bridge is not available; cannot manage a bot without ~/.megrez/herdr-bridge.json");
    const botId = match ? String(match.id) : parsed.botId;
    const resolved = await resolveLocalBotForSend(local, botId);
    return {
      transport: "local",
      hostId: local.host_id,
      host: "127.0.0.1",
      port: local.port,
      token: local.api_token,
      botId: resolved.id,
      botUuid: resolved.uuid,
    };
  }
  if (!match) {
    if (!readControlPlaneConfig()) {
      throw new Error("Control plane not configured; Owner credential required for remote host management");
    }
    throw new Error(`Bot "${parsed.botId}@${hostId}" not found in the Control Plane directory`);
  }
  const botId = String(match.id ?? "").trim();
  const botUuid = typeof match.uuid === "string" ? match.uuid.trim() : "";
  if (!botId || !botUuid) {
    throw new Error(`Bot "${parsed.botId}@${hostId}" has no UUID in the Control Plane directory`);
  }
  return { transport: "host-rpc", hostId, botId, botUuid };
}

async function resolveLocalBotForSend(
  local: LocalBridgeInfo,
  botId: string,
): Promise<{ id: string; uuid: string }> {
  const info = await callMegrezBridgeRpc<{
    host_id?: string;
    bots?: Array<Record<string, unknown>>;
  }>({
    host: "127.0.0.1",
    port: local.port,
    token: local.api_token,
    method: "host.info",
    timeoutMs: 5_000,
  });
  const wanted = botId.trim().toLowerCase();
  const matches = (info.bots ?? []).filter((b) => {
    const id = String(b.id ?? "").trim().toLowerCase();
    const address = typeof b.address === "string" ? b.address.trim().toLowerCase() : "";
    return id === wanted || address === wanted;
  });
  if (matches.length === 0) throw new Error(`Bot "${botId}" not found on local host "${local.host_id}"`);
  if (matches.length > 1) throw new Error(`Bot "${botId}" is ambiguous on local host "${local.host_id}"`);
  const bot = matches[0]!;
  const id = String(bot.id ?? "").trim();
  const uuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
  if (!id || !uuid) throw new Error(`Bot "${botId}@${local.host_id}" has no UUID; refusing to send`);
  return { id, uuid };
}

export async function runFleetCommand(argv: string[]): Promise<void> {
  const { flags } = parseKvArgs(argv);
  const snap = await fetchFleetSnapshot();
  if (flags.json) {
    console.log(JSON.stringify(snap, null, 2));
    return;
  }
  console.log(
    `Megrez Fleet (${snap.mode}) — hosts: ${snap.summary.hosts_online}/${snap.summary.hosts_total}, bots: ${snap.summary.bots_live}/${snap.summary.bots_total}, rooms: ${snap.summary.rooms_total}`,
  );
  for (const b of snap.bots) {
    const status = b.offline ? "offline" : String(b.status ?? "live");
    const engine = String(b.engine ?? "mizar");
    const model = b.model ? ` [${b.model}]` : "";
    const uuidPart = typeof b.uuid === "string" && b.uuid ? `  uuid=${b.uuid.slice(0, 8)}` : "";
    console.log(`  - ${b.address}  (${b.name})${uuidPart}  engine=${engine}  status=${status}${model}  cwd=${b.cwd ?? "-"}`);
  }
  if (snap.rooms.length > 0) {
    console.log("Rooms:");
    for (const r of snap.rooms) {
      const members = Array.isArray(r.members) ? r.members.join(", ") : "";
      console.log(`  - ${r.id}  (${r.name})  members=[${members}]`);
    }
  }
}

export async function runBotCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez bot <subcommand> [options]

Subcommands:
  ls [--json]
  add <id> [--host <host>] [--engine mizar|agy] [--name <name>] [--cwd <dir>] [--role <role>] [--profile <p>] [--provider <p>] [--model <m>] [--json]
  rm <bot[@host]> [--host <host>] [--json]
  send <bot[@host]> "<message>" [--json]
  inspect <bot[@host]> [--json]
  set-cwd <bot[@host]> <dir|default> [--json]
  rename <bot[@host]> "<name>" [--json]
  recover <bot[@host]> [--level restart|reset_session|full_reset] [--json]`);
    return;
  }

  if (sub === "ls" || sub === "list") {
    return runFleetCommand(flags.json ? ["--json"] : []);
  }

  if (sub === "add" || sub === "create") {
    const rawId = positional[0];
    if (!rawId) throw new Error("Usage: megrez bot add <id> [--host <h>] [--engine mizar|agy] [--cwd <dir>]");
    const { botId, hostId } = parseTargetRef(rawId, typeof flags.host === "string" ? flags.host : undefined);
    const ep = await resolveHostEndpoint(hostId);
    const engine = typeof flags.engine === "string" && flags.engine.toLowerCase() === "agy" ? "agy" : "mizar";
    const res = await invokeHostRpc(ep, "bot.create", {
      id: botId,
      name: typeof flags.name === "string" ? flags.name : botId,
      engine,
      ...(typeof flags.role === "string" ? { role: flags.role } : {}),
      ...(typeof flags.profile === "string" ? { profile: flags.profile } : {}),
      ...(typeof flags.cwd === "string" ? { cwd: flags.cwd } : {}),
      ...(typeof flags.provider === "string" ? { provider: flags.provider } : {}),
      ...(typeof flags.model === "string" ? { model: flags.model } : {}),
    });
    if (flags.json) console.log(JSON.stringify({ ...res, host: ep.hostId }, null, 2));
    else console.log(`Created ${botId}@${ep.hostId} (engine=${engine})`);
    return;
  }

  if (sub === "rm" || sub === "remove" || sub === "delete") {
    const rawRef = positional[0];
    if (!rawRef) throw new Error("Usage: megrez bot rm <bot[@host]> [--host <h>]");
    const ep = await resolveBotEndpoint(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const res = await invokeHostRpc(ep, "bot.delete", { id: ep.botId });
    if (flags.json) console.log(JSON.stringify({ ...res, id: ep.botId, host: ep.hostId }, null, 2));
    else console.log(`Removed ${ep.botId}@${ep.hostId}`);
    return;
  }

  if (sub === "send") {
    const rawRef = positional[0];
    const message = positional.slice(1).join(" ").trim();
    if (!rawRef || !message) throw new Error('Usage: megrez bot send <bot[@host]> "<message>"');
    if (flags.from !== undefined) {
      throw new Error("--from is not allowed; sender identity is bound by the transport");
    }
    const parsed = parseTargetRef(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const local = readLocalBridgeInfo();
    const localHostId = local?.host_id?.trim().toLowerCase();

    const sendLocalDirect = async (botId: string) => {
      if (!local) throw new Error(`Local bridge is not available; cannot send directly to "${botId}"`);
      const bot = await resolveLocalBotForSend(local, botId);
      const res = await callMegrezBridgeRpc<{ ok?: boolean; text?: string; error?: string }>({
        host: "127.0.0.1",
        port: local.port,
        token: local.api_token,
        method: "peer.send_message",
        params: {
          bot_id: bot.id,
          bot_uuid: bot.uuid,
          from: `cli@${local.host_id}`,
          text: message,
        },
        timeoutMs: 180_000,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.text || JSON.stringify(res));
    };

    if (parsed.hostId && localHostId && parsed.hostId.trim().toLowerCase() === localHostId) {
      await sendLocalDirect(parsed.botId);
      return;
    }
    if (parsed.hostId && parsed.hostId.trim().toLowerCase() !== localHostId && !readControlPlaneConfig()) {
      throw new Error("Control plane not configured; remote bot send requires an authenticated Owner credential");
    }

    const target = await resolveBotTarget(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    if (!target.match) {
      if (local && (!target.parsed.hostId || target.parsed.hostId.trim().toLowerCase() === localHostId)) {
        await sendLocalDirect(target.parsed.botId);
        return;
      }
      if (!readControlPlaneConfig()) {
        throw new Error("Control plane not configured; remote bot send requires an authenticated Owner credential");
      }
      throw new Error(`Bot "${rawRef}" not found in the Megrez fleet directory`);
    }
    const hostId = String(target.match.host ?? target.parsed.hostId ?? "").trim();
    if (local && localHostId && hostId.toLowerCase() === localHostId) {
      await sendLocalDirect(String(target.match.id));
      return;
    }
    const uuid = typeof target.match.uuid === "string" ? target.match.uuid.trim() : "";
    if (!hostId || !uuid) {
      throw new Error(`Bot "${rawRef}" has no unambiguous host and UUID in the Control Plane directory; refusing to send`);
    }
    const address =
      typeof target.match.address === "string" && target.match.address.trim()
        ? target.match.address.trim()
        : `${String(target.match.id)}@${hostId}`;
    const res = await callControlPlaneApi<{
      ok?: boolean;
      reply?: string;
      queued?: boolean;
      error?: string;
    }>(`/v1/bots/${encodeURIComponent(address)}/turn`, {
      method: "POST",
      body: { text: message, bot_uuid: uuid },
      timeoutMs: 180_000,
    });
    if (res.ok === false || res.error) {
      throw new Error(res.error || `Control Plane rejected message for ${address}`);
    }
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else if (res.queued) console.log(`Host ${hostId} is offline; queued in control-plane mailbox for ${address}`);
    else console.log(res.reply || JSON.stringify(res));
    return;
  }

  if (sub === "inspect" || sub === "skills") {
    const rawRef = positional[0];
    if (!rawRef) throw new Error("Usage: megrez bot inspect <bot[@host]> [--json]");
    const ep = await resolveBotEndpoint(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const res = await invokeHostRpc<{
      id: string;
      uuid?: string | null;
      name: string;
      address: string;
      host_id: string;
      engine: string;
      profile: string;
      tier: string;
      active_chief?: string;
      active_butler: string;
      butler_epoch: number;
      plugins?: string[];
      cwd: string;
      bundle_dir: string;
      skills_dir: string;
      hook_path: string;
      hook_text: string;
      skills: Array<{ name: string; description: string; source?: string; path: string }>;
    }>(ep, "bot.inspect", {});
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const plugins = Array.isArray(res.plugins) && res.plugins.length > 0 ? res.plugins.join(", ") : "none";
    console.log(`${res.address} (${res.name})  tier=${res.tier}  engine=${res.engine}  plugins=[${plugins}]`);
    if (res.uuid) console.log(`  UUID:          ${res.uuid}`);
    console.log(`  Active Chief:  ${res.active_chief ?? res.active_butler} (epoch ${res.butler_epoch})`);
    console.log(`  Workspace:     ${res.cwd}`);
    console.log(`  Bundle Dir:    ${res.bundle_dir}`);
    console.log(`  Skills (${res.skills.length}):`);
    for (const s of res.skills) {
      const src = s.source ? ` [${s.source}]` : "";
      console.log(`    - ${s.name}${src}: ${s.description}`);
      console.log(`      ${s.path}`);
    }
    console.log(`  Session Hook (${res.hook_path}):`);
    for (const line of String(res.hook_text || "").split("\n")) {
      console.log(`    ${line}`);
    }
    return;
  }

  if (sub === "set-cwd") {
    const rawRef = positional[0];
    const dir = positional[1];
    if (!rawRef || !dir) throw new Error("Usage: megrez bot set-cwd <bot[@host]> <dir|default>");
    const ep = await resolveBotEndpoint(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const res = await invokeHostRpc(ep, "bot.set_workspace", { cwd: dir });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Updated workspace for ${ep.botId}@${ep.hostId}: ${(res as { cwd?: string }).cwd ?? dir}`);
    return;
  }

  if (sub === "rename") {
    const rawRef = positional[0];
    const name = positional.slice(1).join(" ").trim();
    if (!rawRef || !name) throw new Error('Usage: megrez bot rename <bot[@host]> "<name>"');
    const ep = await resolveBotEndpoint(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const res = await invokeHostRpc(ep, "bot.rename", { name });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Renamed ${ep.botId}@${ep.hostId} -> ${name}`);
    return;
  }

  if (sub === "recover" || sub === "restart") {
    const rawRef = positional[0];
    if (!rawRef) throw new Error("Usage: megrez bot recover <bot[@host]> [--level restart|reset_session|full_reset]");
    const ep = await resolveBotEndpoint(rawRef, typeof flags.host === "string" ? flags.host : undefined);
    const level = typeof flags.level === "string" ? flags.level : "restart";
    const res = await invokeHostRpc(ep, "bot.recover", { level });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Recovered ${ep.botId}@${ep.hostId} (level=${level})`);
    return;
  }

  throw new Error(`Unknown bot subcommand: "${sub}". Run "megrez bot --help".`);
}

export async function runRoomCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez room <subcommand> [options]

Subcommands:
  ls [--json]
  create "<name>" --members <bot1@h1,bot2@h2> [--json]
  send <room_id> "<message>" [--from <sender>] [--json]
  rm <room_id> [--json]`);
    return;
  }

  if (sub === "ls" || sub === "list") {
    const snap = await fetchFleetSnapshot();
    if (flags.json) console.log(JSON.stringify({ rooms: snap.rooms }, null, 2));
    else {
      for (const r of snap.rooms) {
        console.log(`- ${r.id} (${r.name}) members=[${Array.isArray(r.members) ? r.members.join(", ") : ""}]`);
      }
    }
    return;
  }

  if (sub === "create") {
    const name = positional[0];
    const membersRaw = typeof flags.members === "string" ? flags.members : "";
    const members = membersRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (!name || members.length === 0) {
      throw new Error('Usage: megrez room create "<name>" --members <bot1@h1,bot2@h2>');
    }
    const res = await callControlPlaneApi("/v1/rooms", {
      method: "POST",
      body: { name, members },
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Created room ${(res as { room?: { id?: string } }).room?.id ?? name}`);
    return;
  }

  if (sub === "send") {
    const roomId = positional[0];
    const text = positional.slice(1).join(" ").trim();
    if (!roomId || !text) throw new Error('Usage: megrez room send <room_id> "<message>"');
    const res = await callControlPlaneApi(`/v1/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: "POST",
      body: { text, sender: typeof flags.from === "string" ? flags.from : "owner" },
      timeoutMs: 60_000,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(JSON.stringify(res));
    return;
  }

  if (sub === "rm" || sub === "delete") {
    const roomId = positional[0];
    if (!roomId) throw new Error("Usage: megrez room rm <room_id>");
    const res = await callControlPlaneApi(`/v1/rooms/${encodeURIComponent(roomId)}`, {
      method: "DELETE",
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Deleted room ${roomId}`);
    return;
  }

  throw new Error(`Unknown room subcommand: "${sub}". Run "megrez room --help".`);
}

export async function runScheduleCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez schedule <subcommand> [options]

Subcommands:
  ls [--host <host>] [--json]
  add <title> --prompt "<text>" [--cron "<expr>" | --interval <sec> | --at <iso|ms>] [--host <host>] [--bot <id>] [--tz <iana>] [--mode lifeline|isolated] [--delivery herdr|im|silent] [--json]
  pause <id> [--host <host>] [--json]
  resume <id> [--host <host>] [--json]
  run <id> [--host <host>] [--json]
  runs <id> [--host <host>] [--limit <n>] [--json]
  rm <id> [--host <host>] [--json]`);
    return;
  }

  const hostFlag = typeof flags.host === "string" ? flags.host : undefined;

  if (sub === "ls" || sub === "list") {
    if (hostFlag) {
      const ep = await resolveHostEndpoint(hostFlag);
      const res = await invokeHostRpc<{ items?: Array<Record<string, unknown>> }>(ep, "schedules.list", {
        all: true,
      });
      const items = res.items ?? [];
      if (flags.json) {
        console.log(JSON.stringify({ host: ep.hostId, items }, null, 2));
        return;
      }
      if (items.length === 0) {
        console.log(`No schedules on ${ep.hostId}.`);
        return;
      }
      for (const s of items) {
        console.log(
          `  - ${s.id}  [${s.enabled ? "active" : "paused"}]  (${s.title})  when=${s.when ?? s.cron}  bot=${s.bot ?? "default"}  last=${s.lastStatus ?? "-"}`,
        );
      }
      return;
    }

    const snap = await fetchFleetSnapshot();
    const allItems: Array<Record<string, unknown>> = [];
    const local = readLocalBridgeInfo();
    if (local) {
      const res = await callMegrezBridgeRpc<{ items?: Array<Record<string, unknown>> }>({
        host: "127.0.0.1",
        port: local.port,
        token: local.api_token,
        method: "schedules.list",
        params: { all: true },
        timeoutMs: 5_000,
      });
      for (const item of res.items ?? []) {
        allItems.push({ ...item, hostId: item.hostId ?? local.host_id });
      }
    }
    for (const item of snap.schedules ?? []) {
      const hid = String(item.hostId ?? "");
      if (local && hid.toLowerCase() === local.host_id.toLowerCase()) continue;
      allItems.push(item);
    }
    const remoteHosts = snap.hosts.filter(
      (h) => h.online && (!local || h.hostId.toLowerCase() !== local.host_id.toLowerCase()),
    );
    if (remoteHosts.length > 0 && !Array.isArray(snap.schedules)) {
      throw new Error(
        `Remote schedule listing requires explicit host credentials for: ${remoteHosts.map((h) => h.hostId).join(", ")}`,
      );
    }
    if (flags.json) {
      console.log(JSON.stringify({ items: allItems }, null, 2));
      return;
    }
    if (allItems.length === 0) {
      console.log("No scheduled automations across online hosts.");
      return;
    }
    for (const s of allItems) {
      console.log(
        `  - ${s.id}@${s.hostId}  [${s.enabled ? "active" : "paused"}]  (${s.title})  when=${s.when ?? s.cron}  bot=${s.bot ?? "default"}  last=${s.lastStatus ?? "-"}`,
      );
    }
    return;
  }

  const ep = await resolveHostEndpoint(hostFlag);

  if (sub === "add" || sub === "create") {
    const title = positional.join(" ").trim();
    const prompt = typeof flags.prompt === "string" ? flags.prompt.trim() : "";
    if (!title || !prompt) {
      throw new Error('Usage: megrez schedule add "<title>" --prompt "<text>" [--cron "0 9 * * *" | --interval 3600 | --at <iso|ms>]');
    }
    const cron = typeof flags.cron === "string" ? flags.cron.trim() : undefined;
    const intervalSec =
      typeof flags.interval === "string" ? Number(flags.interval) : undefined;
    const atRaw = typeof flags.at === "string" ? flags.at.trim() : undefined;
    const runAt = atRaw
      ? /^\d+$/.test(atRaw)
        ? Number(atRaw)
        : Date.parse(atRaw)
      : undefined;
    const kind =
      intervalSec !== undefined
        ? "interval"
        : runAt !== undefined
          ? "once"
          : "cron";
    const res = await invokeHostRpc<{ item?: Record<string, unknown> }>(ep, "schedules.create", {
      title,
      prompt,
      kind,
      ...(cron ? { cron } : {}),
      ...(intervalSec !== undefined ? { intervalSec } : {}),
      ...(runAt !== undefined ? { runAt } : {}),
      ...(typeof flags.bot === "string" ? { bot: flags.bot } : {}),
      ...(typeof flags.tz === "string" ? { timezone: flags.tz } : {}),
      ...(typeof flags.mode === "string" ? { sessionMode: flags.mode } : {}),
      ...(typeof flags.delivery === "string" ? { delivery: flags.delivery } : {}),
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Created schedule ${res.item?.id ?? title} on ${ep.hostId}`);
    return;
  }

  if (sub === "pause" || sub === "resume") {
    const id = positional[0];
    if (!id) throw new Error(`Usage: megrez schedule ${sub} <id> [--host <host>]`);
    const res = await invokeHostRpc(ep, "schedules.update", { id, enabled: sub === "resume" });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`${sub === "resume" ? "Resumed" : "Paused"} schedule ${id} on ${ep.hostId}`);
    return;
  }

  if (sub === "run") {
    const id = positional[0];
    if (!id) throw new Error("Usage: megrez schedule run <id> [--host <host>]");
    const res = await invokeHostRpc<{ status?: string; preview?: string; error?: string }>(
      ep,
      "schedules.run",
      { id },
      { timeoutMs: 120_000 },
    );
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Run ${id}: status=${res.status ?? "ok"}${res.error ? ` error=${res.error}` : ""}${res.preview ? `\n${res.preview}` : ""}`);
    return;
  }

  if (sub === "runs") {
    const id = positional[0];
    if (!id) throw new Error("Usage: megrez schedule runs <id> [--host <host>] [--limit <n>]");
    const res = await invokeHostRpc<{ runs?: Array<Record<string, unknown>> }>(ep, "schedules.runs", {
      id,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : 20,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    for (const r of res.runs ?? []) {
      console.log(`  #${r.id}  [${r.status}]  trigger=${r.triggerKind}  attempt=${r.attempt}  ${r.error ?? r.outputPreview ?? ""}`);
    }
    return;
  }

  if (sub === "rm" || sub === "delete") {
    const id = positional[0];
    if (!id) throw new Error("Usage: megrez schedule rm <id> [--host <host>]");
    const res = await invokeHostRpc(ep, "schedules.delete", { id });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Deleted schedule ${id} on ${ep.hostId}`);
    return;
  }

  throw new Error(`Unknown schedule subcommand: "${sub}". Run "megrez schedule --help".`);
}

export async function runOutboxCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez outbox <subcommand> [options]

Subcommands:
  ls [--host <host>] [--bot <id>] [--all] [--after <cursor>] [--json]
  ack [<id>] [--cursor <n>] [--host <host>] [--bot <id>] [--json]`);
    return;
  }

  const hostFlag = typeof flags.host === "string" ? flags.host : undefined;
  const botFlag = typeof flags.bot === "string" ? flags.bot : undefined;
  const ep = await resolveHostEndpoint(hostFlag);

  if (sub === "ls" || sub === "list") {
    const res = await invokeHostRpc<{
      items?: Array<Record<string, unknown>>;
      latestCursor?: number;
      unackedL2Count?: number;
    }>(ep, "outbox.poll", {
      ...(botFlag ? { bot_id: botFlag } : {}),
      ...(typeof flags.after === "string" ? { after_cursor: Number(flags.after) } : {}),
      unacked_only: !flags.all,
      include_l0: Boolean(flags.all),
    });
    if (flags.json) {
      console.log(JSON.stringify({ host: ep.hostId, ...res }, null, 2));
      return;
    }
    const items = res.items ?? [];
    if (items.length === 0) {
      console.log(`Outbox on ${ep.hostId} is clear (cursor=${res.latestCursor ?? 0}).`);
      return;
    }
    for (const e of items) {
      const ack = e.ackedAt ? "acked" : "unread";
      console.log(
        `  #${e.cursor}  [${e.level}/${e.kind}]  (${ack})  bot=${e.botId}  ${e.title} — ${String(e.body ?? "").slice(0, 100)}`,
      );
    }
    return;
  }

  if (sub === "ack") {
    const id = positional[0];
    const upToCursor =
      typeof flags.cursor === "string" ? Number(flags.cursor) : undefined;
    const res = await invokeHostRpc(ep, "outbox.ack", {
      ...(id ? { id } : {}),
      ...(upToCursor !== undefined ? { up_to_cursor: upToCursor } : {}),
      ...(botFlag ? { bot_id: botFlag } : {}),
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Acknowledged outbox on ${ep.hostId}: ${JSON.stringify(res)}`);
    return;
  }

  throw new Error(`Unknown outbox subcommand: "${sub}". Run "megrez outbox --help".`);
}

export async function runInboxCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez inbox <ls|clear> [--host <host>] [--bot <id>] [--status pending|claimed|done|failed|all] [--json]`);
    return;
  }
  const ep = await resolveHostEndpoint(typeof flags.host === "string" ? flags.host : undefined);
  const botFlag = typeof flags.bot === "string" ? flags.bot : undefined;

  if (sub === "ls" || sub === "list") {
    const res = await invokeHostRpc<{ items?: Array<Record<string, unknown>> }>(ep, "inbox.list", {
      ...(botFlag ? { bot_id: botFlag } : {}),
      ...(typeof flags.status === "string" ? { status: flags.status } : {}),
    });
    if (flags.json) {
      console.log(JSON.stringify({ host: ep.hostId, ...res }, null, 2));
      return;
    }
    const items = res.items ?? [];
    if (items.length === 0) {
      console.log(`Inbox on ${ep.hostId} is empty.`);
      return;
    }
    for (const item of items) {
      console.log(
        `  #${item.seq}  [${item.status}/${item.origin}]  session=${item.sessionKey}  attempts=${item.attempts}${item.error ? `  err=${item.error}` : ""}`,
      );
    }
    return;
  }

  if (sub === "clear") {
    const res = await invokeHostRpc(ep, "inbox.clear", { ...(botFlag ? { bot_id: botFlag } : {}) });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Cleared settled inbox rows on ${ep.hostId}: ${JSON.stringify(res)}`);
    return;
  }

  throw new Error(`Unknown inbox subcommand: "${sub}".`);
}

export async function runWorkingStateCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKvArgs(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez working-state <ls|set|clear> [args] [--host <host>] [--bot <id>] [--category correction|constraint|open_question|gap] [--json]`);
    return;
  }
  const ep = await resolveHostEndpoint(typeof flags.host === "string" ? flags.host : undefined);
  const botId = typeof flags.bot === "string" ? flags.bot : "chief";

  if (sub === "ls" || sub === "list") {
    const res = await invokeHostRpc<{ items?: Array<Record<string, unknown>> }>(ep, "working_state.list", {
      bot_id: botId,
    });
    if (flags.json) {
      console.log(JSON.stringify({ host: ep.hostId, bot: botId, ...res }, null, 2));
      return;
    }
    const items = res.items ?? [];
    if (items.length === 0) {
      console.log(`No active working-state entries for ${botId}@${ep.hostId}.`);
      return;
    }
    for (const item of items) {
      console.log(`  [${item.id}] (${item.category}, rev=${item.rev}) ${item.content}`);
    }
    return;
  }

  if (sub === "set") {
    const content = positional.join(" ").trim();
    if (!content) throw new Error('Usage: megrez working-state set "<text>" --category constraint [--bot <id>]');
    const res = await invokeHostRpc(ep, "working_state.set", {
      bot_id: botId,
      category: typeof flags.category === "string" ? flags.category : "constraint",
      content,
      ...(typeof flags.id === "string" ? { id: flags.id } : {}),
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Saved working-state entry on ${botId}@${ep.hostId}`);
    return;
  }

  if (sub === "clear" || sub === "rm") {
    const id = positional[0];
    const res = await invokeHostRpc(ep, "working_state.clear", {
      bot_id: botId,
      ...(id ? { id } : {}),
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Cleared working-state on ${botId}@${ep.hostId}: ${JSON.stringify(res)}`);
    return;
  }

  throw new Error(`Unknown working-state subcommand: "${sub}".`);
}
