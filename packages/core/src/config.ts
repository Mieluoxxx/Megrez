import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { BridgeToolsMode, ReasoningEffort } from "@mizar/sdk";
import yaml from "js-yaml";

export interface MegrezTelegramConfig {
  token?: string;
  apiRoot?: string;
  proxy?: string;
  allowedChats?: string[];
  allowedUsers?: string[];
  groupPolicy?: "mention" | "always";
  streamEditIntervalMs?: number;
  showToolStatus?: boolean;
}

export interface MegrezQqConfig {
  url?: string;
  token?: string;
  selfId?: string;
  aliases?: string[];
  allowedGroups?: string[];
  allowedPrivateUsers?: string[];
  owners?: string[];
  groupPolicy?: "mention" | "always";
  quoteReply?: boolean;
  ackEmoji?: string | false;
  stripMarkdown?: boolean;
  maxChunkChars?: number;
}

/**
 * Capability profile governing which tool domains a Bot is allowed to access:
 * - `main`: Chief of Staff (full capabilities on Owner DM/CLI; only Main Bots hold team-admin tools)
 * - `channel-assistant` (alias: `qq-assistant`): IM group companion (read-only/social channel tools + Owner-triggered team collaboration; NEVER host shell/files, NEVER team governance, NEVER channel governance)
 * - `developer`: Software/coding specialist (full host coding tools + team collaboration; NO team governance, NO channel tools)
 * - `custom`: Explicit manual tool configuration via `disabledTools` / `activeTools`
 */
export type BotCapabilityProfile =
  | "main"
  | "channel-assistant"
  | "qq-assistant"
  | "developer"
  | "custom";

export function isChannelAssistantProfile(
  profile?: BotCapabilityProfile,
): boolean {
  return profile === "channel-assistant" || profile === "qq-assistant";
}

export interface ChannelGroupSnapshot {
  id: string;
  name: string;
  memberCount?: number | null;
  defaultBotRef?: string | null;
}

export interface MegrezChannelAdapter {
  /** Optional channel-native group/guild discovery with member counts and default Bot routing */
  listChannelGroups?: () => Promise<ChannelGroupSnapshot[]>;
  /** Optional hook fired right when a turn is accepted for a session (e.g. pre-ack emoji reaction) */
  onTurnTrigger?: (session: unknown) => Promise<void> | void;
}

export interface MegrezSessionExtensions {
  /** Per-adapter / per-group default Megrez Bot name or ID */
  megrezDefaultBot?: string;
  /** Optional channel-provided ambient context prepended before the user message */
  megrezContextPrefix?: string;
  /** Set by a plugin (e.g. empty-mention waiter or semantic wakeup) to wake the Bot without explicit @mention */
  megrezBypassMention?: boolean;
  /** Set by a plugin (e.g. semantic wakeup rejecting a 3rd-person mention) to suppress AI reply while letting other Koishi plugins run */
  megrezSuppressTurn?: boolean;
  /** Read-only snapshot of recent ambient group lines (for semantic wakeup classification) */
  megrezRecentGroupLines?: string[];
  /** Callback exposed by channel enhancer to promote a non-explicit message into a full group turn (drains `<group_context>` + checks rate limit) */
  megrezPromoteGroupTurn?: () => boolean;
  /** Optional outbound reply interceptors invoked before `session.send(res.text)`. Returning `{ handled: true }` suppresses the text bubble (e.g. converted to voice or deduplicated). */
  megrezBeforeSendReply?: Array<
    (info: {
      botId: string;
      replyText: string;
      usedTools: string[];
      isOwner: boolean;
      isDirect: boolean;
    }) => Promise<{ handled: boolean }> | { handled: boolean }
  >;
  /** Optional callbacks invoked after the AI turn finishes (e.g. to refresh sticky conversation windows) */
  megrezOnTurnComplete?: Array<
    (info: { botId: string; replyText: string; hasError: boolean }) => void
  >;
}

export const DEFAULT_MEGREZ_IDENTITY =
  "You are Megrez, a responsive, thoughtful AI companion and assistant. Respond in the same language as the user unless asked otherwise.";

export type MegrezBotEngine = "mizar" | "agy";

export interface MegrezBotConfig {
  id: string;
  /** Immutable cluster-wide UUID assigned once per Bot and persisted across renames/updates. */
  uuid?: string;
  name: string;
  /** Execution engine for this bot: "mizar" (default) or "agy" (Antigravity ACP). */
  engine?: MegrezBotEngine;
  /** Optional explicit identity tier override ("chief" | "bot"). */
  tier?: "chief" | "bot";
  role?: string;
  profile?: BotCapabilityProfile;
  private?: boolean;
  aliases?: string[];
  identity?: string;
  personality?: string;
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  cwd?: string;
  restrictToWorkspace?: boolean;
  extraDirs?: string[];
  disabledTools?: string[];
  activeTools?: string[];
}

export interface MegrezRoomConfig {
  id: string;
  name: string;
  kind: "dm" | "group";
  description?: string;
  bots: string[];
  adminBotId?: string;
  cwd?: string;
  restrictToWorkspace?: boolean;
  extraDirs?: string[];
}

export interface MegrezStewardConfig {
  /** Enable automatic Context Steward (compact vs part rollover). Defaults to true. */
  enabled?: boolean;
  /** Fraction of effective model context window that triggers Steward check (default 0.80). */
  checkRatio?: number;
  /** Deduplicate superseded file reads in Mizar context pruning (default true). */
  supersedeReads?: boolean;
  /** Drop useless noisy tool results in Mizar context pruning (default true). */
  dropUseless?: boolean;
  /** Keep a warm suffix of recent tokens untouched during pruning. */
  pruneWarmSuffixTokens?: number;
  /** Flush context pruning after N idle minutes. */
  pruneIdleFlushMinutes?: number;
  /** Automatically seal an idle segment after N minutes. */
  idleSealMinutes?: number;
  /** Minimum tokens required before idle sealing triggers. */
  idleSealMinTokens?: number;
}

export interface MegrezInputGuardConfig {
  /** Enable semantic input screening for non-owner group messages (default false) */
  enabled?: boolean;
  /** Screening engine: "decision" (Gemini Decision 1, default), "embedding" (Gemini Embedding 2), or "hybrid" */
  engine?: "decision" | "embedding" | "hybrid";
  /** Gemini Decision 1 model ID (default "gemini-decision-1") */
  decisionModel?: string;
  /** Gemini Decisions API baseUrl (default "https://generativelanguage.googleapis.com/v1beta") */
  decisionBaseUrl?: string;
  /** Explicit Google AI Studio API key for Decision 1 (omit to inherit env or magpie gemini provider key) */
  decisionApiKey?: string;
  /** Mizar provider ID to inherit baseUrl + apiKey from ~/.mizar/models.json (e.g. "magpie") */
  provider?: string;
  /** Explicit baseUrl override (e.g. "http://127.0.0.1:3425/v1" or Google Gemini endpoint) */
  baseUrl?: string;
  /** Explicit API key override (omit to inherit from provider in ~/.mizar/models.json) */
  apiKey?: string;
  /** Wire format: "auto" (default), "openai" (/embeddings), or "gemini" (:embedContent, multimodal) */
  apiFormat?: "auto" | "openai" | "gemini";
  /** Embedding model ID (default "gemini-embedding-2") */
  model?: string;
  /** Output dimensionality via MRL (default 768) */
  dimensions?: number;
  /** Reject when max negative cosine >= rejectThreshold AND (neg - pos) >= marginThreshold */
  rejectThreshold?: number;
  marginThreshold?: number;
  /** Per-group semantic repeat-flood threshold (default 0.92; 0 disables) */
  repeatThreshold?: number;
  repeatWindowSec?: number;
  /** Action on reject: "silent" (default), "react", or "reply" */
  onReject?: "silent" | "react" | "reply";
  /** QQ emoji_id for onReject="react" */
  rejectEmoji?: string;
  /** Fixed reply text for onReject="reply" */
  rejectReply?: string;
  /** Allow message through if embedding endpoint fails/times out (default true) */
  failOpen?: boolean;
  /** Request timeout in ms (default 6000) */
  timeoutMs?: number;
  /** Extra custom boring/spam/injection negative examples */
  negativeExamples?: string[];
  /** Extra custom meaningful positive examples */
  positiveExamples?: string[];
}

export interface MegrezAgentPolicyConfig {
  /** Group trigger policy: "mention" (default, requires @bot/alias/reply) or "always" */
  groupPolicy?: "mention" | "always";
  /** Direct-message policy: "all" (default) or "owner-only" (only owners may 1:1 DM; group chats still open) */
  dmPolicy?: "owner-only" | "all";
  /** Allow host local tools (bash/read/write/edit/codemode/local file upload) inside group chats for role:owner (default false for indirect prompt-injection safety) */
  allowHostToolsInGroup?: boolean;
  /** Buffer ambient (non-mentioned) group chat messages and inject recent context on mention (default true) */
  groupContextBuffer?: boolean;
  /** Max ambient group messages buffered per group (default 40) */
  groupContextMaxMessages?: number;
  /** Per-group rate limit window in seconds (default 60; 0 disables) */
  rateLimitWindowSec?: number;
  /** Max turns per group within rateLimitWindowSec (default 20; owners exempt) */
  rateLimitMax?: number;
  /** Timeout in seconds for bare empty `@bot` follow-up waiter (default 60; 0 disables) */
  emptyMentionTimeoutSec?: number;
  /** Optional persona-consistent reply when an LLM/network error occurs in IM channels */
  errorReply?: string;
  /** Gemini Embedding 2 semantic input guard for non-owner group messages */
  inputGuard?: MegrezInputGuardConfig;
  /** Bot trigger aliases for group mention detection */
  aliases?: string[];
  /** Optional owner user IDs (format: "userId" or "platform:userId") allowed to run admin slash commands */
  owners?: string[];
  /** Blocked user IDs (format: "userId" or "platform:userId") silently ignored across all channels */
  blockedUsers?: string[];
  /** Optional channel/user allowlist (empty = allow all messages reaching the middleware) */
  allowedUsers?: string[];
  allowedChannels?: string[];
  /** Command prefix in Koishi (default "/") */
  commandPrefix?: string[];
}

export interface MegrezMemoryConfig {
  /** Enable automatic idle memory review after turns (default true) */
  autoReview?: boolean;
  /** Enable turn-start SQLite FTS5 + CJK BM25 auto-recall of topic memories (default true) */
  autoRecall?: boolean;
  /** Custom SQLite memory index path (defaults to <memoryDir>/memory-index.sqlite) */
  indexDbFile?: string;
}

export interface MegrezControlPlaneClientConfig {
  /** Base HTTP URL of thin cloud control plane (e.g. "http://control-plane.example:7880") */
  url?: string;
  /** Cluster bearer token (or read from ~/.megrez/cluster-token if omitted) */
  token?: string;
  /** Heartbeat interval in ms (default 15000) */
  intervalMs?: number;
}

export interface MegrezHerdrConfig {
  /** Enable TCP JSON-RPC bridge & herdr-core trust discovery (default true) */
  enabled?: boolean;
  /** Logical host ID advertised to the herdr-core trust ring */
  hostId?: string;
  /** Bind host for TCP bridge (default "0.0.0.0") */
  bindHost?: string;
  /** TCP port for Herdr clients & peer calls (default 7878) */
  port?: number;
  /** Enable herdr-core (`hc`) doc advertisement & machine discovery (default true) */
  enableHerdrCore?: boolean;
  /** Optional thin cloud control-plane client for instant discovery, rooms, and offline mailbox */
  controlPlane?: MegrezControlPlaneClientConfig;
}

export interface MegrezConfig {
  workspace?: string;
  toolsMode?: BridgeToolsMode;
  /** Enforce Mizar codemode-only tool exposure for all bots (default true) */
  codemodeOnly?: boolean;
  steward?: MegrezStewardConfig;
  memory?: MegrezMemoryConfig;
  herdr?: MegrezHerdrConfig;
  provider?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  identity?: string;
  personality?: string;
  sessionsDir?: string;
  lifelineDbFile?: string;
  memoryDir?: string;
  coordinationFile?: string;
  segmentNotesDir?: string;
  isolated?: boolean;
  /** Global HTTP/HTTPS proxy URL passed to Megrez HttpService */
  proxy?: string;
  /** Agent middleware & access policy */
  agent?: MegrezAgentPolicyConfig;
  /** Persistent Bot team roster */
  bots?: MegrezBotConfig[];
  mainBotIds?: string[];
  defaultBotId?: string;
  rooms?: MegrezRoomConfig[];
  /** Built-in channel adapters */
  channels?: {
    telegram?: MegrezTelegramConfig;
    qq?: MegrezQqConfig;
  };
  /**
   * Native Megrez/Cordis plugins (e.g. "snowluma", "x", "obscura", "web-research",
   * "@megrez/plugin-github"). Prefix key with "~" to disable.
   */
  plugins?: Record<string, Record<string, unknown> | boolean | null>;
  /** Legacy Megrez plugin directories (plugin.mjs + optional mcp.json + SKILL.md) */
  pluginDirs?: string[];
}

export function expandHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function resolveMegrezHome(): string {
  const envHome = process.env.MEGREZ_HOME?.trim();
  if (envHome) return path.resolve(expandHomePath(envHome));
  return path.join(os.homedir(), ".megrez");
}

export function resolveDefaultWorkspace(): string {
  return path.join(resolveMegrezHome(), "workspace");
}

export function resolveDefaultSessionsDir(): string {
  return path.join(resolveMegrezHome(), "sessions");
}

export function resolveDefaultLifelineDbFile(): string {
  return path.join(resolveMegrezHome(), "lifeline.sqlite");
}

export function resolveLegacyGatewayStateFile(): string {
  return path.join(resolveMegrezHome(), "gateway-state.json");
}

export function resolveDefaultMemoryDir(): string {
  return path.join(resolveMegrezHome(), "memory");
}

export function resolveDefaultCoordinationFile(): string {
  return path.join(resolveMegrezHome(), "coordination.sqlite");
}

export function resolveDefaultSegmentNotesDir(): string {
  return path.join(resolveMegrezHome(), "segment-notes");
}

export function resolveSessionsDirOption(raw?: string): string | "none" {
  const value = raw?.trim();
  if (!value) return resolveDefaultSessionsDir();
  const lower = value.toLowerCase();
  if (lower === "none" || lower === "off" || lower === "memory") {
    return "none";
  }
  return path.resolve(expandHomePath(value));
}

/**
 * Recursively interpolates `${{ env.VAR }}` placeholders (Koishi Loader style)
 * so secrets stay in environment variables rather than plain config files.
 */
export function interpolateEnv<T>(value: T): T {
  if (typeof value === "string") {
    const exactMatch = value.match(/^\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
    if (exactMatch) {
      return (process.env[exactMatch[1]!] ?? "") as unknown as T;
    }
    return value.replace(
      /\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
      (_m, name: string) => process.env[name] ?? "",
    ) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnv(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateEnv(v);
    }
    return out as T;
  }
  return value;
}

async function readConfigFile(filePath: string): Promise<MegrezConfig | null> {
  if (!existsSync(filePath)) return null;
  const raw = await readFile(filePath, "utf8");
  try {
    const parsed =
      filePath.endsWith(".yml") || filePath.endsWith(".yaml")
        ? yaml.load(raw)
        : JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    return interpolateEnv(parsed as MegrezConfig);
  } catch (err) {
    throw new Error(
      `Failed to parse config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function mergeConfig(base: MegrezConfig, overlay: MegrezConfig): MegrezConfig {
  const mergedPluginDirs = Array.from(
    new Set([...(base.pluginDirs ?? []), ...(overlay.pluginDirs ?? [])]),
  );

  const telegram =
    base.channels?.telegram || overlay.channels?.telegram
      ? { ...base.channels?.telegram, ...overlay.channels?.telegram }
      : undefined;

  const qq =
    base.channels?.qq || overlay.channels?.qq
      ? { ...base.channels?.qq, ...overlay.channels?.qq }
      : undefined;

  const channels =
    telegram || qq
      ? {
          ...(telegram ? { telegram } : {}),
          ...(qq ? { qq } : {}),
        }
      : undefined;

  const mergedBots = (() => {
    const map = new Map<string, MegrezBotConfig>();
    for (const bot of base.bots ?? []) map.set(bot.id, bot);
    for (const bot of overlay.bots ?? []) {
      map.set(bot.id, { ...map.get(bot.id), ...bot });
    }
    return map.size > 0 ? Array.from(map.values()) : undefined;
  })();

  const mergedRooms = (() => {
    const map = new Map<string, MegrezRoomConfig>();
    for (const room of base.rooms ?? []) map.set(room.id, room);
    for (const room of overlay.rooms ?? []) {
      map.set(room.id, { ...map.get(room.id), ...room });
    }
    return map.size > 0 ? Array.from(map.values()) : undefined;
  })();

  const mergedPlugins =
    base.plugins || overlay.plugins
      ? { ...(base.plugins ?? {}), ...(overlay.plugins ?? {}) }
      : undefined;

  const mergedInputGuard =
    base.agent?.inputGuard || overlay.agent?.inputGuard
      ? { ...(base.agent?.inputGuard ?? {}), ...(overlay.agent?.inputGuard ?? {}) }
      : undefined;

  const mergedAgent =
    base.agent || overlay.agent
      ? {
          ...(base.agent ?? {}),
          ...(overlay.agent ?? {}),
          ...(mergedInputGuard ? { inputGuard: mergedInputGuard } : {}),
        }
      : undefined;

  const mergedSteward =
    base.steward || overlay.steward
      ? { ...(base.steward ?? {}), ...(overlay.steward ?? {}) }
      : undefined;

  const mergedMemory =
    base.memory || overlay.memory
      ? { ...(base.memory ?? {}), ...(overlay.memory ?? {}) }
      : undefined;

  const mergedHerdr =
    base.herdr || overlay.herdr
      ? { ...(base.herdr ?? {}), ...(overlay.herdr ?? {}) }
      : undefined;

  return {
    ...base,
    ...overlay,
    ...(mergedPluginDirs.length > 0 ? { pluginDirs: mergedPluginDirs } : {}),
    ...(mergedBots ? { bots: mergedBots } : {}),
    ...(mergedRooms ? { rooms: mergedRooms } : {}),
    ...(mergedPlugins ? { plugins: mergedPlugins } : {}),
    ...(mergedAgent ? { agent: mergedAgent } : {}),
    ...(mergedSteward ? { steward: mergedSteward } : {}),
    ...(mergedMemory ? { memory: mergedMemory } : {}),
    ...(mergedHerdr ? { herdr: mergedHerdr } : {}),
    ...(channels ? { channels } : {}),
  };
}

export async function loadMegrezConfig(explicitWorkspace?: string): Promise<{
  config: MegrezConfig;
  workspace: string;
  loadedFiles: string[];
  configDir: string;
}> {
  const homeDir = resolveMegrezHome();
  const loadedFiles: string[] = [];
  let config: MegrezConfig = {};
  let configDir = homeDir;

  // Priority in global home: config.json (legacy) overlaid by megrez.yaml / megrez.yml
  const globalCandidates = [
    path.join(homeDir, "config.json"),
    path.join(homeDir, "megrez.yaml"),
    path.join(homeDir, "megrez.yml"),
  ];
  for (const file of globalCandidates) {
    const parsed = await readConfigFile(file);
    if (parsed) {
      config = mergeConfig(config, parsed);
      loadedFiles.push(file);
      configDir = path.dirname(file);
    }
  }

  const envWorkspace = process.env.MEGREZ_WORKSPACE?.trim();
  const rawWorkspace = explicitWorkspace ?? envWorkspace ?? config.workspace;
  const workspace = rawWorkspace
    ? path.resolve(expandHomePath(rawWorkspace))
    : resolveDefaultWorkspace();

  const wsCandidates = [
    path.join(workspace, ".megrez", "config.json"),
    path.join(workspace, ".megrez", "megrez.yaml"),
    path.join(workspace, ".megrez", "megrez.yml"),
  ];
  for (const file of wsCandidates) {
    if (globalCandidates.some((g) => path.resolve(g) === path.resolve(file))) {
      continue;
    }
    const parsed = await readConfigFile(file);
    if (parsed) {
      config = mergeConfig(config, parsed);
      loadedFiles.push(file);
      configDir = path.dirname(file);
    }
  }

  return { config, workspace, loadedFiles, configDir };
}
