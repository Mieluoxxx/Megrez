import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { BridgeToolsMode, UnexpectedExitInfo } from "@mizar/sdk";
import type { Context, Plugin } from "cordis";

import { Context as MegrezContextCtor, HttpService } from "./runtime.js";

import * as MegrezAgentPlugin from "./agent-plugin.js";
import { AgyService } from "./agy.js";
import {
  assertNoRetiredConfig,
  resolveMegrezHome,
  resolveSessionsDirOption,
  type MegrezConfig,
} from "./config.js";
import { ControlService } from "./control.js";
import { FederationService } from "./federation.js";
import { HcEventBridgeService } from "./hc-bridge.js";
import { HealthService } from "./health.js";
import { HerdrBridgeService } from "./herdr-bridge.js";
import { InboxService } from "./inbox.js";
import { InputGuardPlugin } from "./input-guard.js";
import { LifelineService } from "./lifeline.js";
import { MemoryService } from "./memory-service.js";
import { MizarService } from "./mizar.js";
import { OutboxService } from "./outbox.js";
import {
  loadPluginsFromConfig,
  type LoadedExternalPlugin,
} from "./plugin-loader.js";
import { ScheduleService } from "./schedules.js";
import { TasksBridgeService } from "./tasks-bridge.js";
import { TeamService } from "./team.js";
import { WorkingStateService } from "./working-state.js";

export interface CreateMegrezAppOptions {
  config: MegrezConfig;
  workspace: string;
  configDir?: string;
  runtimeDir?: string;
  sessionsDir?: string | "none";
  toolsMode?: BridgeToolsMode;
  codemodeOnly?: boolean;
  isolated?: boolean;
  mock?: boolean;
  /** Unix socket path for local CLI control plane; set `false` to disable (e.g. standalone CLI) */
  controlSocket?: string | false;
  /** Optional hook invoked when CLI requests `POST /shutdown` on the control socket */
  onShutdown?: () => Promise<void> | void;
  extraPlugins?: Array<{ plugin: Plugin.Object<Context, any>; config?: unknown }>;
  onUnexpectedExit?: (info: UnexpectedExitInfo) => void;
}

export interface MegrezAppHandle {
  ctx: Context;
  externalPlugins: LoadedExternalPlugin[];
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Composes a headless Cordis `Context` with Megrez's Mizar/Agy runtimes,
 * DS-Bot-style Zero-Session Permanent Lifeline, Memory, Team, Federation,
 * and any configured native Megrez plugins.
 */
export async function createMegrezApp(
  opts: CreateMegrezAppOptions,
): Promise<MegrezAppHandle> {
  const { config, workspace } = opts;
  assertNoRetiredConfig(config, "createMegrezApp");
  const runtimeDir = opts.runtimeDir ?? resolveMegrezHome();
  await mkdir(workspace, { recursive: true });

  const allAliases = Array.from(
    new Set([
      ...(config.agent?.aliases ?? []),
      ...(config.channels?.qq?.aliases ?? []),
      ...(config.bots ?? []).flatMap((b) => [b.name, ...(b.aliases ?? [])]),
    ]),
  ).filter(Boolean);

  const ctx: Context = new MegrezContextCtor({
    prefix: config.agent?.commandPrefix ?? ["/"],
    nickname: allAliases,
    minSimilarity: 1,
  });

  // 1. Lightweight Cordis HTTP service (undici fetch + optional ProxyAgent)
  const proxyUrl =
    config.proxy ??
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;

  ctx.plugin(HttpService as unknown as Plugin.Object<Context, any>, {
    ...(proxyUrl ? { proxyAgent: proxyUrl } : {}),
  });

  // 2. Zero-noise HealthBoard
  ctx.plugin(HealthService as unknown as Plugin.Object<Context, any>);

  // 3. Mizar Engine Service (`ctx.mizar`)
  const sessionsDir =
    opts.sessionsDir !== undefined
      ? opts.sessionsDir
      : resolveSessionsDirOption(config.sessionsDir);
  const toolsMode: BridgeToolsMode =
    opts.toolsMode ?? config.toolsMode ?? "coding";
  const codemodeOnly = opts.codemodeOnly ?? config.codemodeOnly ?? true;
  const isolated = opts.isolated ?? config.isolated ?? false;

  ctx.plugin(MizarService as unknown as Plugin.Object<Context, any>, {
    workspace,
    sessionsDir,
    toolsMode,
    codemodeOnly,
    steward: config.steward,
    isolated,
    mock: Boolean(opts.mock),
    defaultProvider: config.provider,
    defaultModel: config.model,
    onUnexpectedExit: opts.onUnexpectedExit,
  });

  // 3.5 Lazy Antigravity ACP Service (`ctx.agy`) for `engine: "agy"` bots
  ctx.plugin(AgyService as unknown as Plugin.Object<Context, any>, {
    workspace,
  });

  // 4. Hybrid Layered Memory (`ctx.megrezMemory`: Layer 1 Markdown + Layer 2 SQLite FTS5/BM25/Delta/TTL)
  ctx.plugin(MemoryService as unknown as Plugin.Object<Context, any>, {
    memoryDir: config.memoryDir,
    indexDbFile:
      sessionsDir === "none" ? false : config.memory?.indexDbFile,
    autoReview: config.memory?.autoReview,
    autoRecall: config.memory?.autoRecall,
  });

  // 5. DS-Bot Zero-Session Permanent Context (`ctx.lifeline`)
  ctx.plugin(LifelineService as unknown as Plugin.Object<Context, any>, {
    dbFile:
      sessionsDir === "none"
        ? false
        : config.lifelineDbFile,
    segmentNotesDir: config.segmentNotesDir,
    steward: config.steward,
    defaultProvider: config.provider,
    defaultModel: config.model,
    defaultReasoningEffort: config.reasoningEffort,
    workspaceRoot: workspace,
  });

  // 6. Multi-Bot Team Orchestration (`ctx.team`)
  ctx.plugin(TeamService as unknown as Plugin.Object<Context, any>, {
    bots: config.bots,
    defaultBotId: config.defaultBotId,
    rooms: config.rooms,
    coordinationFile:
      sessionsDir === "none" ? false : config.coordinationFile,
    workspaceRoot: workspace,
  });

  // 6.3 Persistent Inbox + Zero-LLM Gate (`ctx.inbox`) & Working State Ledger (`ctx.workingState`)
  ctx.plugin(InboxService as unknown as Plugin.Object<Context, any>, {
    ...(sessionsDir === "none"
      ? { dbFile: false }
      : { dbFile: path.join(runtimeDir, "inbox.sqlite") }),
  });
  ctx.plugin(WorkingStateService as unknown as Plugin.Object<Context, any>, {
    ...(sessionsDir === "none"
      ? { dbFile: false }
      : { dbFile: path.join(runtimeDir, "working-state.sqlite") }),
  });

  // 6.4 Persistent Outbox (`ctx.outbox`) with monotonic cursors, L0/L1/L2 gating & SessionHooks
  ctx.plugin(OutboxService as unknown as Plugin.Object<Context, any>, {
    ...(sessionsDir === "none"
      ? { dbFile: false }
      : { dbFile: path.join(runtimeDir, "outbox.sqlite") }),
  });

  // 6.5 Per-host Scheduled Automations (`ctx.schedules`) + Composable SessionHooks
  ctx.plugin(ScheduleService as unknown as Plugin.Object<Context, any>, {
    ...(sessionsDir === "none"
      ? { dbFile: false, timer: false }
      : { dbFile: path.join(runtimeDir, "schedules.sqlite") }),
  });

  // 6.6 NSHerdr Tasks Board Bridge (`ctx.tasksBridge`) + Role-scoped SessionHooks
  ctx.plugin(TasksBridgeService as unknown as Plugin.Object<Context, any>);

  // 7. Megrez Agent Middleware & Declarative Commands
  ctx.plugin(MegrezAgentPlugin as unknown as Plugin.Object<Context, any>, {
    dmPolicy: config.agent?.dmPolicy ?? "all",
    allowHostToolsInGroup: config.agent?.allowHostToolsInGroup ?? false,
    errorReply: config.agent?.errorReply,
    inputGuard: config.agent?.inputGuard,
    aliases: allAliases,
    blockedUsers: config.agent?.blockedUsers,
    allowedUsers: config.agent?.allowedUsers,
    allowedChannels: config.agent?.allowedChannels,
  });
  const inputGuardConfig = config.agent?.inputGuard;
  if (inputGuardConfig?.enabled === true) {
    ctx.plugin(InputGuardPlugin, inputGuardConfig);
  }

  // 8.5 Local Unix-socket Control Plane for `megrez` CLI (`status`, `bots`, `works`, `chat`, `shutdown`)
  if (opts.controlSocket !== false) {
    ctx.plugin(ControlService as unknown as Plugin.Object<Context, any>, {
      ...(typeof opts.controlSocket === "string"
        ? { socketPath: opts.controlSocket }
        : {}),
      ...(opts.onShutdown ? { onShutdown: opts.onShutdown } : {}),
    });
  }

  // 8.6 Autonomous Peer Federation (`ctx.federation`) + Direct Herdr TCP JSON-RPC Bridge (`ctx.herdrBridge`)
  const herdrEnabled =
    config.herdr?.enabled === true ||
    (opts.controlSocket !== false && config.herdr?.enabled !== false);
  if (herdrEnabled) {
    ctx.plugin(FederationService as unknown as Plugin.Object<Context, any>, {
      ...(config.herdr?.hostId ? { hostId: config.herdr.hostId } : {}),
      ...(config.herdr?.port !== undefined ? { port: config.herdr.port } : {}),
      ...(config.herdr?.enableHerdrCore !== undefined
        ? { enableHerdrCore: config.herdr.enableHerdrCore }
        : {}),
      ...(config.herdr?.controlPlane ? { controlPlane: config.herdr.controlPlane } : {}),
      homeDir: runtimeDir,
      ...(sessionsDir === "none" ? { dbFile: false } : {}),
    });
    ctx.plugin(HerdrBridgeService as unknown as Plugin.Object<Context, any>, {
      ...(config.herdr?.hostId ? { hostId: config.herdr.hostId } : {}),
      ...(config.herdr?.bindHost ? { bindHost: config.herdr.bindHost } : {}),
      ...(config.herdr?.port !== undefined ? { port: config.herdr.port } : {}),
      homeDir: runtimeDir,
    });
    if (config.herdr?.enableHerdrCore !== false) {
      ctx.plugin(HcEventBridgeService as unknown as Plugin.Object<Context, any>, {
        ...(config.herdr?.hostId ? { hostId: config.herdr.hostId } : {}),
      });
    }
  }

  // 9. Extra caller-supplied plugins (e.g. channel-qq, channel-telegram, CliBot, muse-sample)
  for (const entry of opts.extraPlugins ?? []) {
    ctx.plugin(entry.plugin, entry.config);
  }

  // 10. External native Megrez/Cordis plugins (e.g. `snowluma`, `x`, `obscura`, `web-research`)
  const baseDir = opts.configDir ?? process.cwd();
  const externalPlugins = await loadPluginsFromConfig(
    ctx,
    config.plugins,
    baseDir,
  );


  const stopApp = async () => {
    const lifeline = ctx.lifeline;
    if (lifeline) {
      lifeline.beginShutdown();
      await lifeline.waitForShutdown();
    }
    await ctx.stop();
  };
  let stopPromise: Promise<void> | null = null;

  return {
    ctx,
    externalPlugins,
    async start() {
      try {
        await ctx.start();
        if (ctx.team.listBots().some((bot) => (bot.engine ?? "mizar") === "mizar")) {
          await ctx.mizar.ensureStarted();
        }
      } catch (err) {
        await stopApp();
        throw err;
      }
    },
    stop() {
      if (!stopPromise) stopPromise = stopApp();
      return stopPromise;
    },
  };
}
