import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  expandHomePath,
  formatEngineSessionStartOutput,
  renderHcWorkerContextHook,
  renderRoleSessionHook,
  resolveMegrezHome,
  type BotHookTier,
  type MegrezBotEngine,
} from "@megrez/core";

import {
  callControlPlaneApi,
  callMegrezBridgeRpc,
  readControlPlaneConfig,
  readLocalBridgeInfo,
} from "./fleet.js";

function parseKv(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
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
        if (key === "json" || key === "help" || key === "as-butler") {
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

function resolveMegrezRootDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // apps/cli/dist/commands -> repo root is 4 levels up
  return path.resolve(here, "../../../..");
}

function resolveMizarBin(): string {
  if (process.env.MIZAR_BIN && existsSync(process.env.MIZAR_BIN)) return process.env.MIZAR_BIN;
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "mizar"),
    "/opt/homebrew/bin/mizar",
    "/usr/local/bin/mizar",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const out = execFileSync("which", ["mizar"], { encoding: "utf8" }).trim();
    if (out) return out;
  } catch {
    // ignore
  }
  return "mizar";
}

function writeFileSecure(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, { encoding: "utf8", mode });
  try {
    chmodSync(filePath, mode);
  } catch {
    // ignore
  }
}

export function installMegrezCliWrapper(rootDir = resolveMegrezRootDir()): string {
  const binDir = path.join(os.homedir(), ".local", "bin");
  mkdirSync(binDir, { recursive: true });
  const wrapperPath = path.join(binDir, "megrez");
  const entry = path.join(rootDir, "apps", "cli", "dist", "index.js");
  const nodeBin = process.execPath;
  const script = [
    "#!/usr/bin/env bash",
    `export PATH="${path.dirname(nodeBin)}:$HOME/Library/pnpm/bin:$HOME/.local/share/pnpm/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
    `exec "${nodeBin}" "${entry}" "$@"`,
    "",
  ].join("\n");
  writeFileSecure(wrapperPath, script, 0o755);
  return wrapperPath;
}

export function linkMegrezSkills(rootDir = resolveMegrezRootDir()): string[] {
  const skillSrc = path.join(rootDir, "skills", "megrez");
  if (!existsSync(path.join(skillSrc, "SKILL.md"))) return [];
  const targets = [
    path.join(os.homedir(), ".agents", "skills", "megrez"),
    path.join(os.homedir(), ".claude", "skills", "megrez"),
    path.join(os.homedir(), ".codex", "skills", "megrez"),
    path.join(os.homedir(), ".gemini", "antigravity-cli", "skills", "megrez"),
  ];
  const linked: string[] = [];
  for (const dst of targets) {
    try {
      mkdirSync(path.dirname(dst), { recursive: true });
      try {
        lstatSync(dst);
        rmSync(dst, { recursive: true, force: true });
      } catch {
        // does not exist
      }
      symlinkSync(skillSrc, dst);
      linked.push(dst);
    } catch {
      // skip unwritable dirs
    }
  }
  return linked;
}

// ── 1. Client Boundary: `megrez login` ──

export async function runLoginCommand(argv: string[]): Promise<void> {
  const { positional, flags } = parseKv(argv);
  if (flags.help || positional.length === 0) {
    console.log(`Usage: megrez login <control-plane-url> --token <sk_owner_*|sk_machine_*> [--json]

Saves ~/.megrez/control-plane.json (0600) and verifies connectivity to the Control Plane.`);
    return;
  }
  const url = positional[0]!.trim().replace(/\/+$/, "");
  const token = typeof flags.token === "string" ? flags.token.trim() : "";
  if (!token) throw new Error("--token <sk_owner_*|sk_machine_*> is required");

  const res = await fetch(`${url}/v1/fleet`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(6_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Control Plane rejected token (HTTP ${res.status}): ${errText}`);
  }

  let role = "machine";
  try {
    const cpRes = await fetch(`${url}/v1/cp/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4_000),
    });
    if (cpRes.ok) role = "owner";
  } catch {
    // non-fatal
  }

  const cpFile = path.join(resolveMegrezHome(), "control-plane.json");
  writeFileSecure(cpFile, `${JSON.stringify({ url, token }, null, 2)}\n`, 0o600);
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, url, role, config_path: cpFile }, null, 2));
  } else {
    console.log(`Logged in to ${url} as ${role} (saved ${cpFile})`);
  }
}

// ── 2. Control Plane Boundary: `megrez cp` ──

export async function runCpCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKv(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez cp <subcommand> [options]

Subcommands (requires owner credential sk_owner_*):
  status [--json]                   Show active butler, enrolled machines, and cluster health
  enroll <host_id> [--json]         Mint a per-machine sk_machine_<host>_* key for a Computer
  revoke <host_id> [--json]         Revoke a Computer's key and evict it from the fleet immediately
  butler [set <bot@host>] [--json]  Show or designate the single authoritative personal Butler
  rotate-owner [--json]             Rotate sk_owner_* and update local ~/.megrez/control-plane.json
  owner-bind --platform <p> --account <id> --user <id> [--json]
  owner-unbind --platform <p> --account <id> --user <id> [--json]
  chief-grant --uuid <uuid> --epoch <epoch> [--json]
                                    Issue a chief grant and write ~/.megrez/chief-grant.json (0600)`);
    return;
  }

  if (sub === "status") {
    const data = await callControlPlaneApi<{
      butler: { address: string; uuid?: string | null; epoch: number } | null;
      machines: Array<{ hostId: string; keyPrefix: string; revoked: boolean }>;
      hosts_online: number;
      hosts_total: number;
      rooms_total: number;
      uptime_ms: number;
    }>("/v1/cp/status");
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const upMin = Math.round((data.uptime_ms ?? 0) / 60_000);
    console.log(
      `Megrez Control Plane — hosts: ${data.hosts_online}/${data.hosts_total}, rooms: ${data.rooms_total}, uptime: ${upMin}m`,
    );
    console.log(
      data.butler?.address
        ? `  Active Butler: ${data.butler.address} (epoch ${data.butler.epoch})`
        : "  Active Butler: vacant",
    );
    console.log(`  Enrolled Computers (${data.machines.length}):`);
    for (const m of data.machines) {
      console.log(`    - ${m.hostId}  key=${m.keyPrefix}…  ${m.revoked ? "REVOKED" : "active"}`);
    }
    return;
  }

  if (sub === "enroll") {
    const hostId = positional[0];
    if (!hostId) throw new Error("Usage: megrez cp enroll <host_id> [--json]");
    const res = await callControlPlaneApi<{
      ok: boolean;
      host_id: string;
      machine_token: string;
      key_prefix: string;
    }>("/v1/cp/enroll", { method: "POST", body: { host_id: hostId } });
    const cp = readControlPlaneConfig();
    if (flags.json) {
      console.log(JSON.stringify({ ...res, cp_url: cp?.url ?? null }, null, 2));
      return;
    }
    console.log(`Enrolled Computer "${res.host_id}" (key prefix: ${res.key_prefix}…)`);
    console.log("Run on that machine:");
    console.log(`  megrez login ${cp?.url ?? "<control-plane-url>"} --token ${res.machine_token}`);
    console.log(`  megrez daemon install --host ${res.host_id}`);
    return;
  }

  if (sub === "revoke") {
    const hostId = positional[0];
    if (!hostId) throw new Error("Usage: megrez cp revoke <host_id> [--json]");
    const res = await callControlPlaneApi("/v1/cp/revoke", {
      method: "POST",
      body: { host_id: hostId },
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Revoked Computer "${hostId}" and evicted it from the fleet.`);
    return;
  }

  if (sub === "butler") {
    if (positional[0] === "set" && positional[1]) {
      const res = await callControlPlaneApi<{ ok: boolean; butler: { address: string; epoch: number } }>(
        "/v1/cp/butler",
        { method: "POST", body: { address: positional[1] } },
      );
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`Active Butler set to ${res.butler.address} (epoch ${res.butler.epoch})`);
      return;
    }
    const status = await callControlPlaneApi<{
      butler: { address: string; uuid?: string | null; epoch: number } | null;
    }>("/v1/cp/status");
    if (flags.json) console.log(JSON.stringify(status.butler, null, 2));
    else if (status.butler?.address) {
      console.log(`Active Butler: ${status.butler.address} (epoch ${status.butler.epoch})`);
    } else {
      console.log("Active Butler: vacant");
    }
    return;
  }

  if (sub === "rotate-owner") {
    const cp = readControlPlaneConfig();
    const res = await callControlPlaneApi<{ ok: boolean; owner_token: string }>("/v1/cp/rotate-owner", {
      method: "POST",
      body: {},
    });
    if (cp && res.owner_token) {
      const cpFile = path.join(resolveMegrezHome(), "control-plane.json");
      writeFileSecure(cpFile, `${JSON.stringify({ url: cp.url, token: res.owner_token }, null, 2)}\n`, 0o600);
    }
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`Rotated sk_owner_* token and updated ~/.megrez/control-plane.json.`);
    return;
  }

  if (sub === "owner-bind" || sub === "owner-unbind") {
    const pick = (flag: string, index: number): string => {
      const value = flags[flag];
      if (typeof value === "string" && value.trim()) return value.trim();
      const item = positional[index];
      return typeof item === "string" ? item.trim() : "";
    };
    const platform = pick("platform", 0);
    const accountId = pick("account", 1);
    const userId = pick("user", 2);
    if (!platform || !accountId || !userId) {
      throw new Error(
        `Usage: megrez cp ${sub} --platform <platform> --account <account_id> --user <user_id> [--json]`,
      );
    }
    const action = sub === "owner-bind" ? "bind" : "unbind";
    const res = await callControlPlaneApi<{ ok?: boolean }>("/v1/cp/owner-binding", {
      method: "POST",
      body: {
        action,
        platform,
        account_id: accountId,
        user_id: userId,
      },
    });
    if (res.ok === false) throw new Error("Control plane rejected owner binding update");
    const summary = {
      ok: true,
      action,
      platform,
      account_id: accountId,
      user_id: userId,
    };
    if (flags.json) console.log(JSON.stringify(summary, null, 2));
    else console.log(`Owner binding ${action} completed for ${platform}:${accountId}:${userId}.`);
    return;
  }

  if (sub === "chief-grant") {
    const uuid =
      typeof flags.uuid === "string" ? flags.uuid.trim() : (positional[0]?.trim() ?? "");
    const epochRaw =
      typeof flags.epoch === "string" ? flags.epoch.trim() : (positional[1]?.trim() ?? "");
    if (!uuid || !/^\d+$/.test(epochRaw)) {
      throw new Error("Usage: megrez cp chief-grant --uuid <uuid> --epoch <epoch> [--json]");
    }
    const epoch = Number(epochRaw);
    if (!Number.isSafeInteger(epoch)) {
      throw new Error("Invalid chief grant epoch");
    }
    const res = await callControlPlaneApi<{
      ok?: boolean;
      uuid?: unknown;
      epoch?: unknown;
      token?: unknown;
    }>("/v1/cp/chief-grant", {
      method: "POST",
      body: { uuid, epoch },
    });
    if (
      res.ok !== true ||
      typeof res.uuid !== "string" ||
      res.uuid !== uuid ||
      typeof res.epoch !== "number" ||
      res.epoch !== epoch ||
      typeof res.token !== "string" ||
      !res.token.trim()
    ) {
      throw new Error("Control plane returned an invalid chief grant response");
    }
    const grantFile = path.join(resolveMegrezHome(), "chief-grant.json");
    writeFileSecure(
      grantFile,
      `${JSON.stringify({ uuid: res.uuid, epoch: res.epoch, token: res.token }, null, 2)}\n`,
      0o600,
    );
    if (flags.json) {
      console.log(
        JSON.stringify(
          { ok: true, uuid: res.uuid, epoch: res.epoch, grant_path: grantFile },
          null,
          2,
        ),
      );
    } else {
      console.log(`Stored chief grant for ${res.uuid} (epoch ${res.epoch}) at ${grantFile}`);
    }
    return;
  }

  throw new Error(`Unknown cp subcommand: "${sub}". Run "megrez cp --help".`);
}

// ── 3. Host Daemon Boundary: `megrez daemon` ──

export async function runDaemonCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { flags } = parseKv(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez daemon <subcommand> [options]

Subcommands:
  install [--host <id>]  Install ~/.local/bin/megrez, link skills, and register OS daemon
  start | stop | restart | status      Control the resident Megrez gateway daemon (launchd / systemd)
  logs                                 Show recent daemon logs`);
    return;
  }

  const isMac = process.platform === "darwin";
  const rootDir = resolveMegrezRootDir();
  const gatewayEntry = path.join(rootDir, "apps", "gateway", "dist", "index.js");
  const nodeBin = process.execPath;
  const mizarBin = resolveMizarBin();
  const uid = process.getuid ? process.getuid() : 501;

  if (sub === "install") {
    if (flags["as-butler"] !== undefined) {
      throw new Error("--as-butler is no longer supported; Chief is appointed only by Control Plane");
    }
    const wrapper = installMegrezCliWrapper(rootDir);
    const linkedSkills = linkMegrezSkills(rootDir);
    const hostId =
      typeof flags.host === "string" && flags.host.trim()
        ? flags.host.trim().toLowerCase()
        : (readLocalBridgeInfo()?.host_id ?? os.hostname().split(".")[0]!.toLowerCase());
    const megHome = resolveMegrezHome();
    const ymlPath = path.join(megHome, "megrez.yml");
    if (!existsSync(ymlPath)) {
      const botId = `${hostId}-ops`;
      const botName = `${hostId} 运维`;
      const yml = [
        "herdr:",
        "  enabled: true",
        `  hostId: ${hostId}`,
        "  bindHost: 0.0.0.0",
        "  port: 7878",
        "  enableHerdrCore: true",
        `defaultBotId: ${botId}`,
        "bots:",
        `  - id: ${botId}`,
        `    name: ${botName}`,
        `    cwd: ${os.homedir()}`,
        "",
      ].join("\n");
      writeFileSecure(ymlPath, yml, 0o600);
    }

    const servicePathEnv = `${path.dirname(nodeBin)}:${path.join(os.homedir(), ".local", "bin")}:${path.join(os.homedir(), ".local", "share", "pnpm", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;

    if (isMac) {
      const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "com.megrez.gateway.plist");
      const logDir = path.join(megHome, "logs");
      mkdirSync(logDir, { recursive: true });
      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.megrez.gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${gatewayEntry}</string>
  </array>
  <key>WorkingDirectory</key><string>${os.homedir()}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${os.homedir()}</string>
    <key>PATH</key><string>${servicePathEnv}</string>
    <key>MIZAR_BIN</key><string>${mizarBin}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${path.join(logDir, "gateway.out.log")}</string>
  <key>StandardErrorPath</key><string>${path.join(logDir, "gateway.err.log")}</string>
</dict>
</plist>
`;
      writeFileSecure(plistPath, plist, 0o644);
      spawnSync("launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "ignore" });
      spawnSync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { stdio: "inherit" });
      spawnSync("launchctl", ["kickstart", "-k", `gui/${uid}/com.megrez.gateway`], { stdio: "inherit" });
    } else {
      const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
      const unitName = existsSync(path.join(unitDir, "megrez-gateway.service"))
        ? "megrez-gateway.service"
        : "megrez.service";
      const unitPath = path.join(unitDir, unitName);
      const unit = `[Unit]
Description=Megrez Unified AI Gateway (${hostId})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${rootDir}
ExecStart=${nodeBin} ${gatewayEntry}
Restart=always
RestartSec=5
Environment=HOME=${os.homedir()}
Environment=PATH=${servicePathEnv}
Environment=MIZAR_BIN=${mizarBin}

[Install]
WantedBy=default.target
`;
      writeFileSecure(unitPath, unit, 0o644);
      spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
      spawnSync("systemctl", ["--user", "enable", "--now", unitName], { stdio: "inherit" });
      spawnSync("systemctl", ["--user", "restart", unitName], { stdio: "inherit" });
    }

    if (flags.json) {
      console.log(JSON.stringify({ ok: true, host_id: hostId, wrapper, node: nodeBin, mizar: mizarBin, skills: linkedSkills }, null, 2));
    } else {
      console.log(`Installed Megrez daemon for host "${hostId}" (node=${nodeBin}, mizar=${mizarBin})`);
      console.log(`CLI wrapper: ${wrapper}`);
      console.log(`Linked skills: ${linkedSkills.length} location(s)`);
    }
    return;
  }

  const resolveSystemdUnit = () => {
    const unitDir = path.join(os.homedir(), ".config", "systemd", "user");
    return existsSync(path.join(unitDir, "megrez-gateway.service"))
      ? "megrez-gateway.service"
      : "megrez.service";
  };

  if (sub === "start" || sub === "restart") {
    if (isMac) {
      spawnSync("launchctl", ["kickstart", "-k", `gui/${uid}/com.megrez.gateway`], { stdio: "inherit" });
    } else {
      spawnSync("systemctl", ["--user", sub, resolveSystemdUnit()], { stdio: "inherit" });
    }
    return;
  }
  if (sub === "stop") {
    if (isMac) {
      const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "com.megrez.gateway.plist");
      spawnSync("launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "inherit" });
    } else {
      spawnSync("systemctl", ["--user", "stop", resolveSystemdUnit()], { stdio: "inherit" });
    }
    return;
  }
  if (sub === "status") {
    if (isMac) {
      const res = spawnSync("launchctl", ["print", `gui/${uid}/com.megrez.gateway`], { encoding: "utf8" });
      const lines = (res.stdout || res.stderr || "").split("\n").filter((l) => /state =|pid =|job state/.test(l));
      console.log(lines.join("\n") || "com.megrez.gateway not loaded");
    } else {
      spawnSync("systemctl", ["--user", "status", resolveSystemdUnit(), "--no-pager"], { stdio: "inherit" });
    }
    return;
  }
  if (sub === "logs") {
    if (isMac) {
      const errLog = path.join(resolveMegrezHome(), "logs", "gateway.err.log");
      if (existsSync(errLog)) {
        const lines = readFileSync(errLog, "utf8").split("\n").slice(-50);
        console.log(lines.join("\n"));
      } else {
        console.log("(no gateway.err.log yet)");
      }
    } else {
      spawnSync("journalctl", ["--user", "-u", resolveSystemdUnit(), "-n", "50", "--no-pager"], { stdio: "inherit" });
    }
    return;
  }

  throw new Error(`Unknown daemon subcommand: "${sub}". Run "megrez daemon --help".`);
}

// ── 4. Project-Level Hooks & Skills: `megrez hook` ──

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function runHookCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { positional, flags } = parseKv(argv.slice(1));
  if (!sub || sub === "-h" || sub === "--help" || flags.help) {
    console.log(`Usage: megrez hook <subcommand> [options]

Subcommands:
  session-start --engine mizar|agy [--cwd <dir>] [--bot <id>] [--tier chief|bot]
      Emit strict SessionStart hook JSON for Mizar (.mizar) or Antigravity (.agy / .agents).
  stop --engine mizar|agy [--cwd <dir>] [--bot <id>]
      Publish a concise turn-completion update to local Megrez Outbox (non-blocking).
  pre-compact --engine mizar|agy [--cwd <dir>] [--bot <id>]
      Snapshot git branch/status into local Megrez working_state ledger before compaction.
  install [dir] [--tier chief|bot] [--bot <id>]
      Scaffold project-level .mizar/plugins/megrez, .agy/, and .agents/ SessionStart/Stop/PreCompact hooks + skills.`);
    return;
  }

  if (sub === "session-start") {
    const rawEngine = typeof flags.engine === "string" ? flags.engine.toLowerCase() : "mizar";
    const engine: MegrezBotEngine = rawEngine === "agy" ? "agy" : "mizar";
    let stdinPayload: Record<string, unknown> = {};
    try {
      const rawIn = await readStdinText();
      if (rawIn.startsWith("{")) stdinPayload = JSON.parse(rawIn) as Record<string, unknown>;
    } catch {
      // ignore non-JSON stdin
    }

    const cwdRaw =
      (typeof flags.cwd === "string" ? flags.cwd : "") ||
      (typeof stdinPayload.cwd === "string" ? stdinPayload.cwd : "") ||
      (Array.isArray(stdinPayload.workspacePaths) && typeof stdinPayload.workspacePaths[0] === "string"
        ? stdinPayload.workspacePaths[0]
        : "") ||
      process.cwd();
    const cwd = path.resolve(expandHomePath(cwdRaw));

    const localBridge = readLocalBridgeInfo();
    const hostId = localBridge?.host_id ?? os.hostname().split(".")[0]!.toLowerCase();
    const botId = typeof flags.bot === "string" && flags.bot.trim() ? flags.bot.trim() : path.basename(cwd);
    const explicitTier =
      flags.tier === "chief" || flags.tier === "bot"
        ? (flags.tier as BotHookTier)
        : undefined;

    const hook = renderRoleSessionHook({
      botId,
      hostId,
      engine,
      cwd,
      explicitTier,
    });

    // If running inside an `hc` child terminal owned by a Megrez Bot, inject reverse-reporting context.
    let ownerBot = (process.env.MEGREZ_OWNER_BOT || "").trim();
    let workId = (process.env.MEGREZ_WORK_ID || "").trim();
    const hcTermId = (process.env.HC_TERMINAL_ID || "").trim();
    if (!ownerBot && hcTermId) {
      try {
        const rawTerm = execFileSync("hc", ["get", hcTermId, "--json"], {
          encoding: "utf8",
          timeout: 1_500,
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            ...process.env,
            PATH: `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ""}`,
          },
        });
        const parsed = JSON.parse(rawTerm) as { labels?: Record<string, string> };
        ownerBot = String(parsed.labels?.owner_bot || "").trim();
        if (!workId) workId = String(parsed.labels?.work_id || "").trim();
      } catch {
        // Ignore if `hc` is unavailable or terminal metadata cannot be fetched
      }
    }
    const hcContext = ownerBot
      ? renderHcWorkerContextHook({
          ownerBot,
          terminalId: hcTermId || undefined,
          workId: workId || undefined,
        })
      : "";
    const fullText = hcContext ? `${hook.text}\n\n${hcContext}` : hook.text;
    const out = formatEngineSessionStartOutput(engine, fullText);
    if (out) process.stdout.write(`${out}\n`);
    return;
  }

  if (sub === "stop") {
    let stdinPayload: Record<string, unknown> = {};
    try {
      const rawIn = await readStdinText();
      if (rawIn.startsWith("{")) stdinPayload = JSON.parse(rawIn) as Record<string, unknown>;
    } catch {
      // ignore
    }
    const cwdRaw =
      (typeof flags.cwd === "string" ? flags.cwd : "") ||
      (typeof stdinPayload.cwd === "string" ? stdinPayload.cwd : "") ||
      process.cwd();
    const cwd = path.resolve(expandHomePath(cwdRaw));
    const botId =
      typeof flags.bot === "string" && flags.bot.trim()
        ? flags.bot.trim()
        : path.basename(cwd);
    const localBridge = readLocalBridgeInfo();
    if (localBridge?.api_token) {
      const summary =
        (typeof stdinPayload.summary === "string" && stdinPayload.summary.trim()) ||
        (typeof stdinPayload.last_assistant_message === "string" &&
          stdinPayload.last_assistant_message.trim().slice(0, 260)) ||
        `Coding turn settled in ${path.basename(cwd)}`;
      await callMegrezBridgeRpc({
        host: "127.0.0.1",
        port: localBridge.port,
        token: localBridge.api_token,
        method: "outbox.publish",
        params: {
          bot_id: botId,
          kind: "task_update",
          level: "L0",
          title: `Session settled (${path.basename(cwd)})`,
          body: summary,
          delivery: "silent",
        },
        timeoutMs: 2_500,
      }).catch(() => undefined);
    }
    return;
  }

  if (sub === "pre-compact") {
    let stdinPayload: Record<string, unknown> = {};
    try {
      const rawIn = await readStdinText();
      if (rawIn.startsWith("{")) stdinPayload = JSON.parse(rawIn) as Record<string, unknown>;
    } catch {
      // ignore
    }
    const cwdRaw =
      (typeof flags.cwd === "string" ? flags.cwd : "") ||
      (typeof stdinPayload.cwd === "string" ? stdinPayload.cwd : "") ||
      process.cwd();
    const cwd = path.resolve(expandHomePath(cwdRaw));
    const botId =
      typeof flags.bot === "string" && flags.bot.trim()
        ? flags.bot.trim()
        : path.basename(cwd);
    const branch = spawnSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 2_000,
    }).stdout?.trim();
    const dirty = spawnSync("git", ["-C", cwd, "status", "--short"], {
      encoding: "utf8",
      timeout: 2_000,
    }).stdout?.trim();
    const localBridge = readLocalBridgeInfo();
    if (localBridge?.api_token && (branch || dirty)) {
      const lines = [
        `PreCompact snapshot (${path.basename(cwd)}): branch=${branch || "unknown"}`,
        ...(dirty ? [`dirty files:\n${dirty.split("\n").slice(0, 12).join("\n")}`] : ["working tree clean"]),
      ];
      await callMegrezBridgeRpc({
        host: "127.0.0.1",
        port: localBridge.port,
        token: localBridge.api_token,
        method: "working_state.set",
        params: {
          id: `precompact:${botId}`,
          bot_id: botId,
          lifeline_key: `dm:${botId}`,
          category: "gap",
          content: lines.join("\n"),
        },
        timeoutMs: 2_500,
      }).catch(() => undefined);
    }
    return;
  }

  if (sub === "install") {
    const targetDir = path.resolve(expandHomePath(positional[0] || process.cwd()));
    const rootDir = resolveMegrezRootDir();
    const megrezBin = path.join(os.homedir(), ".local", "bin", "megrez");
    const extraFlags: string[] = [];
    if (typeof flags.tier === "string") extraFlags.push("--tier", flags.tier);
    if (typeof flags.bot === "string") extraFlags.push("--bot", flags.bot);

    const skillSrc = path.join(rootDir, "skills", "megrez");
    const copyOrLinkSkill = (dstDir: string) => {
      mkdirSync(dstDir, { recursive: true });
      const srcSkill = path.join(skillSrc, "SKILL.md");
      if (existsSync(srcSkill)) {
        copyFileSync(srcSkill, path.join(dstDir, "SKILL.md"));
      }
      const refSrc = path.join(skillSrc, "references", "commands.md");
      if (existsSync(refSrc)) {
        mkdirSync(path.join(dstDir, "references"), { recursive: true });
        copyFileSync(refSrc, path.join(dstDir, "references", "commands.md"));
      }
    };

    // 1. Mizar project plugin bundle: <dir>/.mizar/plugins/megrez/{plugin.json, hooks.json, skills/megrez/SKILL.md}
    const mizarPluginDir = path.join(targetDir, ".mizar", "plugins", "megrez");
    mkdirSync(mizarPluginDir, { recursive: true });
    writeFileSync(
      path.join(mizarPluginDir, "plugin.json"),
      `${JSON.stringify(
        {
          id: "megrez",
          name: "Megrez",
          version: "1.0.0",
          description: "Megrez Octopus fleet SessionStart hook and CLI skill",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const extraSuffix = extraFlags.length > 0 ? ` ${extraFlags.join(" ")}` : "";
    writeFileSync(
      path.join(mizarPluginDir, "hooks.json"),
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                command: "/bin/sh",
                args: ["-c", `"$HOME/.local/bin/megrez" hook session-start --engine mizar${extraSuffix}`],
                timeout_ms: 5000,
              },
            ],
            Stop: [
              {
                command: "/bin/sh",
                args: ["-c", `"$HOME/.local/bin/megrez" hook stop --engine mizar${extraSuffix}`],
                timeout_ms: 4000,
              },
            ],
            PreCompact: [
              {
                command: "/bin/sh",
                args: ["-c", `"$HOME/.local/bin/megrez" hook pre-compact --engine mizar${extraSuffix}`],
                timeout_ms: 4000,
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    copyOrLinkSkill(path.join(mizarPluginDir, "skills", "megrez"));

    // 2. Antigravity & shared project discovery: <dir>/.agents/ and <dir>/.agy/
    const agyHooksJson = `${JSON.stringify(
      {
        "megrez-session-hook": {
          SessionStart: [
            {
              type: "command",
              command: `~/.local/bin/megrez hook session-start --engine agy${extraSuffix}`,
              timeout: 10,
            },
          ],
          Stop: [
            {
              type: "command",
              command: `~/.local/bin/megrez hook stop --engine agy${extraSuffix}`,
              timeout: 5,
            },
          ],
          PreCompact: [
            {
              type: "command",
              command: `~/.local/bin/megrez hook pre-compact --engine agy${extraSuffix}`,
              timeout: 5,
            },
          ],
        },
      },
      null,
      2,
    )}\n`;

    for (const dirName of [".agents", ".agy"]) {
      const base = path.join(targetDir, dirName);
      mkdirSync(base, { recursive: true });
      writeFileSync(path.join(base, "hooks.json"), agyHooksJson, "utf8");
      copyOrLinkSkill(path.join(base, "skills", "megrez"));
    }

    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            workspace: targetDir,
            mizar_plugin: mizarPluginDir,
            agy_dir: path.join(targetDir, ".agy"),
            agents_dir: path.join(targetDir, ".agents"),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Installed Megrez project hooks & skills into ${targetDir}:`);
      console.log(`  - .mizar/plugins/megrez/ (plugin.json, hooks.json, skills/megrez/)`);
      console.log(`  - .agy/ (hooks.json, skills/megrez/)`);
      console.log(`  - .agents/ (hooks.json, skills/megrez/)`);
    }
    return;
  }

  throw new Error(`Unknown hook subcommand: "${sub}". Run "megrez hook --help".`);
}
