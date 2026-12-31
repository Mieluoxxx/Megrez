import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BridgeToolsMode } from "@mizar/sdk";
import {
  resolveDefaultControlSocketPath,
  resolveMegrezHome,
} from "@megrez/core";

import { isDaemonAlive, requestUnixJson } from "../ipc.js";

export const SAMPLE_YAML = `# Megrez headless Cordis configuration (~/.megrez/megrez.yml)
# Supports \${{ env.VAR }} interpolation and ~ prefix to disable plugins.

workspace: ~/.megrez/workspace
toolsMode: coding

steward:
  enabled: true
  checkRatio: 0.8

agent:
  groupPolicy: mention
  # owners: ["your-qq-or-tg-user-id"]

bots:
  - id: chief
    name: Chief
    role: Chief of Staff

# Built-in channels (optional)
# channels:
#   qq:
#     url: ws://127.0.0.1:3001
#     token: \${{ env.QQ_ONEBOT_TOKEN }}
#     aliases: ["Chief", "Megrez"]
#   telegram:
#     token: \${{ env.TELEGRAM_BOT_TOKEN }}

# Native Megrez/Cordis plugins (short name, @megrez/* package, or local path)
# plugins:
#   obscura: {}
#   x:
#     cookies: \${{ env.X_AUTH_TOKEN }}
#     whe_translate: true
#     model: default
#     detectXLinks: true
#     useForward: false
`;


export type Subcommand =
  | "init"
  | "start"
  | "shutdown"
  | "status"
  | "bots"
  | "teams"
  | "guard"
  | "works"
  | "memory"
  | "history"
  | "model"
  | "effort"
  | "chat"
  | "stop"
  | "steer"
  | "handoff"
  | "new-part"
  | "clear";

export const SUBCOMMANDS = new Set<Subcommand>([
  "init",
  "start",
  "shutdown",
  "status",
  "bots",
  "teams",
  "guard",
  "works",
  "memory",
  "history",
  "model",
  "effort",
  "chat",
  "stop",
  "steer",
  "handoff",
  "new-part",
  "clear",
]);

export interface CliFlags {
  subcommand: Subcommand;
  positional: string[];
  bot?: string;
  all: boolean;
  only?: string;
  workspace?: string;
  sessionsDir?: string;
  toolsMode?: BridgeToolsMode;
  isolated?: boolean;
  mock: boolean;
  daemon: boolean;
  standalone: boolean;
  clearQueue: boolean;
}


export async function runInit(): Promise<void> {
  const home = resolveMegrezHome();
  const target = path.join(home, "megrez.yml");
  await mkdir(home, { recursive: true });
  if (existsSync(target)) {
    console.log(`Config already exists: ${target}`);
    return;
  }
  await writeFile(target, SAMPLE_YAML, { encoding: "utf8", mode: 0o600 });
  console.log(`Created ${target}`);
}


export function resolveGatewayEntry(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(selfDir, "../../../gateway/dist/index.js");
}

export function buildGatewayArgs(flags: CliFlags): string[] {
  const args: string[] = [];
  if (flags.only) args.push("--only", flags.only);
  if (flags.workspace) args.push("--workspace", flags.workspace);
  if (flags.sessionsDir) args.push("--sessions-dir", flags.sessionsDir);
  if (flags.toolsMode) args.push("--tools-mode", flags.toolsMode);
  if (flags.isolated) args.push("--isolated");
  if (flags.mock) args.push("--mock");
  return args;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function runStart(flags: CliFlags): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (await isDaemonAlive(socketPath)) {
    console.log(`Megrez gateway is already running (socket=${socketPath}).`);
    return;
  }

  const gatewayEntry = resolveGatewayEntry();
  if (!existsSync(gatewayEntry)) {
    console.error(
      `Gateway build not found at ${gatewayEntry}. Run \`pnpm -r build\` first.`,
    );
    process.exit(1);
  }

  const gwArgs = buildGatewayArgs(flags);

  if (!flags.daemon) {
    const child = spawn(process.execPath, [gatewayEntry, ...gwArgs], {
      stdio: "inherit",
      env: process.env,
    });
    const forward = (sig: NodeJS.Signals) => {
      if (!child.killed) child.kill(sig);
    };
    process.on("SIGINT", () => forward("SIGINT"));
    process.on("SIGTERM", () => forward("SIGTERM"));
    await new Promise<void>((resolve) => {
      child.once("exit", (code) => {
        process.exitCode = code ?? 0;
        resolve();
      });
    });
    return;
  }

  const logDir = path.join(resolveMegrezHome(), "logs");
  await mkdir(logDir, { recursive: true });
  const logPath = path.join(logDir, "gateway.log");
  const outFd = openSync(logPath, "a");

  const child = spawn(process.execPath, [gatewayEntry, ...gwArgs], {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: process.env,
  });
  const pid = child.pid;
  child.unref();
  closeSync(outFd);

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await isDaemonAlive(socketPath)) {
      console.log(
        `Megrez gateway started in background (pid=${pid ?? "?"}, socket=${socketPath}, log=${logPath}).`,
      );
      return;
    }
    if (pid && !isPidAlive(pid)) {
      console.error(
        `Megrez gateway exited during startup. Check log: ${logPath}`,
      );
      process.exit(1);
    }
    await sleep(150);
  }

  console.error(
    `Timed out waiting for Megrez gateway control socket (${socketPath}). Check log: ${logPath}`,
  );
  process.exit(1);
}

export async function runShutdown(): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    console.log("Megrez gateway is not running.");
    return;
  }
  await requestUnixJson(socketPath, "POST", "/shutdown");
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!(await isDaemonAlive(socketPath))) {
      console.log("Megrez gateway stopped.");
      return;
    }
    await sleep(100);
  }
  console.log("Shutdown signal sent to Megrez gateway (still stopping).");
}

