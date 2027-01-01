#!/usr/bin/env node
import type { BridgeToolsMode } from "@mizar/sdk";
import { createTelegramPlugin } from "@megrez/channel-telegram";
import {
  createMegrezApp,
  hostEngineStatus,
  loadMegrezConfig,
  resolveSessionsDirOption,
  type MegrezConfig,
} from "@megrez/core";
import type { Context, Plugin } from "cordis";

interface GatewayCliFlags {
  only?: Set<string>;
  workspace?: string;
  sessionsDir?: string;
  toolsMode?: BridgeToolsMode;
  isolated?: boolean;
  mock: boolean;
}

const RETIRED_AGENT_FIELDS = [
  "groupPolicy",
  "groupContextBuffer",
  "groupContextMaxMessages",
  "rateLimitWindowSec",
  "rateLimitMax",
  "emptyMentionTimeoutSec",
] as const;

function assertNoRetiredAgentConfig(config: MegrezConfig): void {
  const agent = config.agent as unknown as Record<string, unknown> | undefined;
  if (!agent) return;
  const found = RETIRED_AGENT_FIELDS.filter((key) => agent[key] !== undefined);
  if (found.length > 0) {
    throw new Error(
      `Retired agent config field(s): ${found.join(", ")}. Configure channel policy on the channel instance instead.`,
    );
  }
}

function stripLegacyQqConfig(config: MegrezConfig): MegrezConfig {
  if (!config.channels?.qq) return config;
  const channels = { ...config.channels };
  delete (channels as unknown as { qq?: unknown }).qq;
  return { ...config, channels };
}

function splitCsv(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseArgs(argv: string[]): GatewayCliFlags {
  let only: Set<string> | undefined;
  let workspace: string | undefined;
  let sessionsDir: string | undefined;
  let toolsMode: BridgeToolsMode | undefined;
  let isolated: boolean | undefined;
  let mock = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only") {
      const items = splitCsv(argv[++i])?.map((s) => s.toLowerCase());
      if (items) only = new Set(items);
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
    } else if (arg === "-h" || arg === "--help") {
      console.log(`Usage: megrez-gateway [OPTIONS]
  --only <telegram>            Enable only specified built-in channels
  -C, --workspace <dir>        Workspace directory (default: ~/.megrez/workspace)
  --sessions-dir <dir|none>    Sessions persistence dir (default: ~/.megrez/sessions)
  --tools-mode <mode>          Built-in Mizar tools: coding (default) or none
  --isolated                   Skip ~/.mizar global config
  --mock                       Force offline mock model`);
      process.exit(0);
    }
  }

  return {
    only,
    workspace,
    sessionsDir,
    toolsMode,
    isolated,
    mock,
  };
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const loaded = await loadMegrezConfig(flags.workspace);
  const { workspace, loadedFiles, configDir } = loaded;
  assertNoRetiredAgentConfig(loaded.config);
  const config = stripLegacyQqConfig(loaded.config);

  const extraPlugins: Array<{
    plugin: Plugin.Object<Context, any>;
    config?: unknown;
  }> = [];
  const enabledChannels: string[] = [];

  const allowChannel = (id: string) =>
    !flags.only || flags.only.has(id.toLowerCase());

  const tgCfg = config.channels?.telegram;
  const tgToken = process.env.TELEGRAM_BOT_TOKEN ?? tgCfg?.token;
  if (allowChannel("telegram") && tgToken) {
    const envGroupPolicy =
      process.env.TELEGRAM_GROUP_POLICY === "always"
        ? "always"
        : process.env.TELEGRAM_GROUP_POLICY === "mention"
          ? "mention"
          : undefined;
    extraPlugins.push({
      plugin: createTelegramPlugin({
        token: tgToken,
        apiRoot: process.env.TELEGRAM_API_ROOT ?? tgCfg?.apiRoot,
        proxyUrl:
          process.env.TELEGRAM_PROXY ??
          process.env.HTTPS_PROXY ??
          process.env.https_proxy ??
          process.env.HTTP_PROXY ??
          process.env.http_proxy ??
          tgCfg?.proxy,
        allowedChatIds:
          splitCsv(process.env.TELEGRAM_ALLOWED_CHATS) ?? tgCfg?.allowedChats,
        allowedUserIds:
          splitCsv(process.env.TELEGRAM_ALLOWED_USERS) ?? tgCfg?.allowedUsers,
        defaultBot: (tgCfg as unknown as { defaultBot?: string } | undefined)?.defaultBot,
        groupPolicy: envGroupPolicy ?? tgCfg?.groupPolicy ?? "mention",
        streamEditIntervalMs: tgCfg?.streamEditIntervalMs,
        showToolStatus: tgCfg?.showToolStatus,
        onLog: (msg) => console.error(msg),
      }) as unknown as Plugin.Object<Context, any>,
    });
    enabledChannels.push("telegram");
  }

  const envToolsMode = process.env.MEGREZ_TOOLS_MODE?.trim().toLowerCase();
  const parsedEnvToolsMode: BridgeToolsMode | undefined =
    envToolsMode === "none" || envToolsMode === "coding"
      ? envToolsMode
      : undefined;
  const toolsMode: BridgeToolsMode =
    flags.toolsMode ?? parsedEnvToolsMode ?? config.toolsMode ?? "coding";

  let stopping = false;
  let appHandle: Awaited<ReturnType<typeof createMegrezApp>> | null = null;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await appHandle?.stop();
    process.exit(0);
  };

  const app = await createMegrezApp({
    config,
    workspace,
    configDir,
    sessionsDir: resolveSessionsDirOption(flags.sessionsDir ?? config.sessionsDir),
    toolsMode,
    isolated: flags.isolated ?? config.isolated ?? false,
    mock: flags.mock,
    extraPlugins,
    onShutdown: shutdown,
    onUnexpectedExit: (info) => {
      if (stopping) return;
      console.error(
        `[megrez-gateway] mizar bridge exited unexpectedly (code=${info.code}, signal=${info.signal}); exiting for process supervisor restart.`,
      );
      process.exit(1);
    },
  });
  appHandle = app;

  await app.start();

  const { protocol, provider, model, mock } = hostEngineStatus(app.ctx);
  console.log(
    `Megrez headless Cordis gateway started (channels=${enabledChannels.join(",") || "cli-only"}, plugins=${app.externalPlugins.length}, bots=${app.ctx.team?.listBots().length ?? 1}, protocol=${protocol}, provider=${provider}, model=${model}, mock=${mock}, workspace=${workspace}, configs=${loadedFiles.length}).`,
  );

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
