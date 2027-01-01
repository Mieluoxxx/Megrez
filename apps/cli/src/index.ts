#!/usr/bin/env node
import type { BridgeToolsMode } from "@mizar/sdk";
import { resolveDefaultControlSocketPath } from "@megrez/core";

import { runAttachedChat, runStandaloneChat } from "./commands/chat.js";
import {
  runInit,
  runShutdown,
  runStart,
  SUBCOMMANDS,
  type CliFlags,
  type Subcommand,
} from "./commands/daemon.js";
import {
  runBotCommand,
  runFleetCommand,
  runInboxCommand,
  runOutboxCommand,
  runRoomCommand,
  runScheduleCommand,
  runWorkingStateCommand,
} from "./commands/fleet.js";
import {
  runCpCommand,
  runDaemonCommand,
  runHookCommand,
  runLoginCommand,
} from "./commands/platform.js";
import {
  parseHistoryArg,
  parseMemoryArg,
  runBots,
  runEffort,
  runGuard,
  runHistory,
  runMemory,
  runModel,
  runStatus,
  runTeams,
  runWorks,
} from "./commands/inspect.js";
import { runWorksCommand } from "./commands/works.js";
import { isDaemonAlive, requestUnixJson, requireDaemonSocket } from "./ipc.js";

function printHelp(): void {
  console.log(`Usage: megrez [COMMAND] [OPTIONS]

Commands:
  start [-d|--daemon]          Start the Megrez gateway (foreground, or background with -d)
  shutdown                     Stop the running Megrez gateway cleanly
  chat [bot]                   Interactive chat (auto-attaches to running gateway, or starts standalone)
  status                       Show gateway health, uptime, channels (or offline config summary)
  login <url> --token <tok>    Log in to Megrez Control Plane (owner sk_owner_* or machine sk_machine_*)
  cp <status|enroll|revoke|butler|rotate-owner>  Manage Control Plane trust & unique Butler (owner only)
  daemon <install|start|stop|restart|status|logs> Manage resident host daemon (launchd / systemd)
  hook <session-start|install> Emit or scaffold project-level .mizar / .agy SessionStart hooks & skills
  fleet [--json]               Show all cluster hosts, bots (mizar/agy), and rooms across the fleet
  bot <add|rm|send|set-cwd|rename|recover|ls>  Manage & message bots on any host
  room <ls|create|send|rm>     Manage & message cross-host federated rooms
  schedule <ls|add|run|rm|runs> Manage per-host scheduled automations (cron/interval/once)
  outbox <ls|ack>              Inspect or acknowledge persistent Outbox reports & alerts
  inbox <ls|clear>             Inspect or clear persistent Inbox queue
  working-state <ls|set|clear> Manage Bot working-state ledger (survives Part handoffs)
  bots                         Show all Bots, status, permanent Part number, context %, and model
  teams [id] [memory|history|clear]  List all Teams (Personal + every group) or inspect a group team
  guard <text>                 Test Gemini Embedding 2 input screening verdict & scores on sample text
  works [delegate|show|answer|cancel] Manage or inspect delegated works
  memory [bot] [--all]         Show 2-layer long-term memories (Layer 1 Markdown + Layer 2 SQLite)
  history [bot] [all|<N>]      Load full conversation context history (active Part, all Parts, or last N)
  model [query] [--bot <id>]   Show available models or switch a Bot's model (number, id, or reset)
  effort [level] [--bot <id>]  Show or set reasoning effort (off|low|medium|high|xhigh|max|reset)
  stop [bot] [--clear-queue]   Stop active turn on a Bot in the running gateway
  steer [--bot <id>] <text>    Steer an active turn mid-flight
  handoff [bot]                Start a new Part carrying forward the current work
  clear / new-part [bot]       Clear active context into a clean new Part (keeps archive & memory)
  init                         Scaffold ~/.megrez/megrez.yml

Options:
  -d, --daemon                 Run \`start\` detached in background (logs to ~/.megrez/logs/gateway.log)
  --all                        Show memories across all Bots and rooms (\`memory\`)
  --only <qq,telegram>         Enable only specified built-in channels (\`start\`)
  --bot <name|id>              Target Bot for chat / memory / steer / stop / new-part
  --standalone                 Force local standalone runtime instead of attaching to gateway
  -C, --workspace <dir>        Workspace directory (start / standalone mode)
  --sessions-dir <dir|none>    Sessions persistence dir (start / standalone mode)
  --tools-mode <mode>          Built-in Mizar tools: coding (default) or none
  --isolated                   Skip ~/.mizar global config (start / standalone mode)
  --mock                       Force offline mock model`);
}

function parseArgs(argv: string[]): CliFlags {
  let subcommand: Subcommand | undefined;
  const positional: string[] = [];
  let bot: string | undefined;
  let all = false;
  let only: string | undefined;
  let workspace: string | undefined;
  let sessionsDir: string | undefined;
  let toolsMode: BridgeToolsMode | undefined;
  let isolated: boolean | undefined;
  let mock = false;
  let daemon = false;
  let standalone = false;
  let clearQueue = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!subcommand && !arg.startsWith("-") && SUBCOMMANDS.has(arg as Subcommand)) {
      subcommand = arg as Subcommand;
    } else if (arg === "--bot") {
      bot = argv[++i];
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--only") {
      only = argv[++i];
    } else if (arg === "-d" || arg === "--daemon") {
      daemon = true;
    } else if (arg === "-C" || arg === "--workspace") {
      workspace = argv[++i];
    } else if (arg === "--sessions-dir") {
      sessionsDir = argv[++i];
    } else if (arg === "--tools-mode") {
      const m = (argv[++i] ?? "").trim().toLowerCase();
      if (m === "none" || m === "coding") toolsMode = m;
    } else if (arg === "--isolated") {
      isolated = true;
    } else if (arg === "--mock") {
      mock = true;
      standalone = true;
    } else if (arg === "--standalone") {
      standalone = true;
    } else if (arg === "--clear-queue") {
      clearQueue = true;
    } else if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else {
      positional.push(arg);
    }
  }

  return {
    subcommand: subcommand ?? "chat",
    positional,
    bot,
    all,
    only,
    workspace,
    sessionsDir,
    toolsMode,
    isolated,
    mock,
    daemon,
    standalone,
    clearQueue,
  };
}


function steerFailureMessage(reason?: string): string {
  const code = reason ?? "unknown";
  switch (code) {
    case "idle":
      return `No active turn is running (reason: ${code}).`;
    case "unsupported":
      return `This session does not support steering (reason: ${code}).`;
    case "attachments":
      return `This session does not support steering with attachments (reason: ${code}).`;
    case "in_progress":
      return `Steering is already in progress (reason: ${code}).`;
    case "rejected":
      return `Steering was rejected (reason: ${code}).`;
    case "injection_failed":
      return `Steer result unknown (reason: ${code}): 结果未知，勿重复发送。`;
    default:
      return `Steering failed (reason: ${code}).`;
  }
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === "login") {
    await runLoginCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "cp") {
    await runCpCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "daemon") {
    await runDaemonCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "hook") {
    await runHookCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "fleet") {
    await runFleetCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "bot") {
    await runBotCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "room") {
    await runRoomCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "schedule" || rawArgv[0] === "schedules") {
    await runScheduleCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "outbox") {
    await runOutboxCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "inbox") {
    await runInboxCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "working-state" || rawArgv[0] === "ws") {
    await runWorkingStateCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "works") {
    await runWorksCommand(rawArgv.slice(1));
    return;
  }

  const flags = parseArgs(rawArgv);

  if (flags.subcommand === "init") {
    await runInit();
    return;
  }
  if (flags.subcommand === "start") {
    await runStart(flags);
    return;
  }
  if (flags.subcommand === "shutdown") {
    await runShutdown();
    return;
  }
  if (flags.subcommand === "status") {
    await runStatus();
    return;
  }
  if (flags.subcommand === "bots") {
    await runBots();
    return;
  }
  if (flags.subcommand === "teams") {
    await runTeams(flags.positional, flags.bot, flags.all);
    return;
  }
  if (flags.subcommand === "guard") {
    const sample = flags.positional.join(" ").trim();
    if (!sample) {
      console.error('Usage: pnpm cli guard "<sample message text>"');
      process.exit(2);
    }
    await runGuard(sample);
    return;
  }
  if (flags.subcommand === "works") {
    await runWorks();
    return;
  }
  if (flags.subcommand === "memory") {
    const parsed = parseMemoryArg(flags.positional[0], flags.bot, flags.all);
    await runMemory(parsed);
    return;
  }
  if (flags.subcommand === "history") {
    const arg = flags.positional.join(" ").trim();
    const parsed = parseHistoryArg(arg, flags.bot, flags.all);
    await runHistory(parsed);
    return;
  }
  if (flags.subcommand === "model") {
    const query = flags.positional.join(" ").trim() || undefined;
    await runModel(flags.bot, query);
    return;
  }
  if (flags.subcommand === "effort") {
    const level = flags.positional[0];
    await runEffort(flags.bot, level);
    return;
  }
  if (flags.subcommand === "stop") {
    const socketPath = await requireDaemonSocket();
    const target = flags.bot ?? flags.positional[0];
    const { data } = await requestUnixJson<{
      ok?: boolean;
      botId?: string;
      cancelled?: boolean;
      clearedQueue?: number;
      error?: string;
    }>(socketPath, "POST", "/stop", {
      ...(target ? { bot: target } : {}),
      clearQueue: flags.clearQueue,
    });
    if (!data.ok) {
      console.error(data.error ?? "Failed to stop Bot");
      process.exit(1);
    }
    console.log(
      `Bot ${data.botId}: cancelled=${data.cancelled}, clearedQueue=${data.clearedQueue ?? 0}`,
    );
    return;
  }
  if (flags.subcommand === "steer") {
    const socketPath = await requireDaemonSocket();
    const text = flags.positional.join(" ").trim();
    if (!text) {
      console.error("Usage: megrez steer [--bot <id>] <message>");
      process.exit(2);
    }
    const { data } = await requestUnixJson<{
      ok?: boolean;
      accepted?: boolean;
      reason?: string;
      error?: string;
    }>(socketPath, "POST", "/steer", {
      ...(flags.bot ? { bot: flags.bot } : {}),
      text,
    });
    if (data.accepted === true) {
      console.log("Steered message into active turn.");
      return;
    }
    if (data.ok === false && !data.reason) {
      console.error(data.error ?? "Failed to steer");
      process.exit(1);
    }
    const reason = data.reason ?? "unknown";
    console.error(`Steer failed (reason=${reason}): ${steerFailureMessage(reason)}`);
    process.exit(1);
  }
  if (flags.subcommand === "new-part" || flags.subcommand === "clear" || flags.subcommand === "handoff") {
    const withHandoff = flags.subcommand === "handoff";
    const socketPath = await requireDaemonSocket();
    const target = flags.bot ?? flags.positional[0];
    const { data } = await requestUnixJson<{
      ok?: boolean;
      botId?: string;
      partNumber?: number;
      error?: string;
    }>(socketPath, "POST", "/new-part", {
      withHandoff,
      ...(target ? { bot: target } : {}),
    });
    if (!data.ok) {
      console.error(data.error ?? "Failed to start new part");
      process.exit(1);
    }
    console.log(
      withHandoff ? `Bot ${data.botId}: started Part ${data.partNumber} with handoff.` :
      `Bot ${data.botId}: context cleared — started clean Part ${data.partNumber} (archive & long-term memory preserved).`,
    );
    return;
  }

  // `chat` (default): auto-attach to running gateway daemon unless `--standalone` / `--mock`
  const targetBot = flags.bot ?? flags.positional[0];
  const socketPath = resolveDefaultControlSocketPath();
  if (!flags.standalone && (await isDaemonAlive(socketPath))) {
    await runAttachedChat(socketPath, targetBot);
    return;
  }

  await runStandaloneChat(flags);
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
