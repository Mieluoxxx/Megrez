import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { BridgeToolsMode, ReasoningEffort } from "@mizar/sdk";
import yaml from "js-yaml";

import { VALID_REASONING_EFFORTS } from "./bot-config/values.js";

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
  /** Read-only snapshot of recent ambient group lines (for semantic wakeup classification) */
  megrezRecentGroupLines?: string[];
  megrezAmbient?: Array<{ id: string; sender: string; line: string }>;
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
  /** Direct-message policy: "all" (default) or "owner-only" (only owners may 1:1 DM; group chats still open) */
  dmPolicy?: "owner-only" | "all";
  /** Allow host local tools (bash/read/write/edit/codemode/local file upload) inside group chats for role:owner (default false for indirect prompt-injection safety) */
  allowHostToolsInGroup?: boolean;
  /** Optional persona-consistent reply when an LLM/network error occurs in IM channels */
  errorReply?: string;
  /** Gemini Embedding 2 semantic input guard for non-owner group messages */
  inputGuard?: MegrezInputGuardConfig;
  /** Bot trigger aliases for group mention detection */
  aliases?: string[];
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

export function resolveMegrezConfigDir(): string {
  const envConfig = process.env.MEGREZ_CONFIG_HOME?.trim();
  if (envConfig) return path.resolve(expandHomePath(envConfig));
  return resolveMegrezHome();
}

export function resolveMegrezConfigFile(): string {
  return path.join(resolveMegrezConfigDir(), "megrez.yml");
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
    const readEnv = (name: string): string => {
      const envValue = process.env[name];
      if (envValue === undefined || envValue === "") {
        throw new Error(
          `Missing environment variable "${name}" explicitly referenced by configuration.`,
        );
      }
      return envValue;
    };
    const exactMatch = value.match(/^\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/);
    if (exactMatch) {
      return readEnv(exactMatch[1]!) as unknown as T;
    }
    return value.replace(
      /\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g,
      (_m, name: string) => readEnv(name),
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
    const hasContent = raw
      .split("\n")
      .map((line) => line.trim())
      .some((line) => line.replace(/#.*$/, "").trim().length > 0);
    if (!hasContent) return {};
    const parsed = yaml.load(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      (Object.getPrototypeOf(parsed) !== Object.prototype &&
        Object.getPrototypeOf(parsed) !== null)
    ) {
      throw new Error("top-level YAML value must be a mapping");
    }
    return interpolateEnv(parsed as MegrezConfig);
  } catch (err) {
    throw new Error(
      `Failed to parse config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const KNOWN_CONFIG_KEYS = new Set([
  "workspace",
  "toolsMode",
  "codemodeOnly",
  "steward",
  "memory",
  "herdr",
  "provider",
  "model",
  "reasoningEffort",
  "sessionsDir",
  "lifelineDbFile",
  "memoryDir",
  "coordinationFile",
  "segmentNotesDir",
  "isolated",
  "proxy",
  "agent",
  "bots",
  "defaultBotId",
  "rooms",
  "channels",
  "plugins",
]);

function validateModelFields(
  source: string,
  scope: string,
  provider?: unknown,
  model?: unknown,
) {
  if (typeof provider !== "string" || typeof model !== "string") return;
  const p = provider.trim();
  const m = model.trim();
  if (p && m && m.startsWith(`${p}/`)) {
    throw new Error(
      `Invalid model "${m}" at ${source} (${scope}): provider prefix "${p}/" must not be included in the model id.`,
    );
  }
}

function validateReasoningEffort(source: string, scope: string, value: unknown) {
  if (value === undefined) return;
  if (
    typeof value !== "string" ||
    !(VALID_REASONING_EFFORTS as readonly string[]).includes(value)
  ) {
    throw new Error(
      `Invalid reasoningEffort ${JSON.stringify(value)} at ${source} (${scope}). Valid levels: ${VALID_REASONING_EFFORTS.join(", ")}.`,
    );
  }
}

export function assertNoRetiredConfig(config: MegrezConfig, source: string): void {
  const raw = config as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(raw, "mainBotIds")) {
    throw new Error(
      `Retired configuration field "mainBotIds" in ${source}; Bot main roles come from the team directory.`,
    );
  }
  const rawAgent = raw.agent;
  if (rawAgent && typeof rawAgent === "object") {
    const agent = rawAgent as Record<string, unknown>;
    if (agent.owners !== undefined) {
      throw new Error(
        `Local agent.owners in ${source} is retired; bind owners in Control Plane with POST /v1/cp/owner-binding and verify them with POST /v1/owner/verify.`,
      );
    }
    const retiredAgentKeys = [
      "groupPolicy",
      "groupContextBuffer",
      "groupContextMaxMessages",
      "rateLimitWindowSec",
      "rateLimitMax",
      "emptyMentionTimeoutSec",
    ].filter((key) => agent[key] !== undefined);
    if (retiredAgentKeys.length > 0) {
      throw new Error(
        `Retired agent configuration field(s) ${retiredAgentKeys.join(", ")} in ${source}; configure groupPolicy on each channel plugin instance and configure channel buffering/rate limits through channel capabilities.`,
      );
    }
  }
  const rawChannels = raw.channels;
  if (rawChannels && typeof rawChannels === "object") {
    for (const [name, value] of Object.entries(
      rawChannels as Record<string, unknown>,
    )) {
      if (!value || typeof value !== "object") continue;
      if (Object.prototype.hasOwnProperty.call(value, "owners")) {
        throw new Error(
          `Local channels.${name}.owners in ${source} is retired; bind owners in Control Plane with POST /v1/cp/owner-binding and verify them with POST /v1/owner/verify.`,
        );
      }
    }
  }
}

function validateMegrezConfig(config: MegrezConfig, source: string): void {
  assertNoRetiredConfig(config, source);
  for (const key of Object.keys(config as Record<string, unknown>)) {
    if (!KNOWN_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown configuration field "${key}" in ${source}.`);
    }
  }
  validateModelFields(source, "config", config.provider, config.model);
  validateReasoningEffort(source, "config", config.reasoningEffort);
  for (const bot of config.bots ?? []) {
    const scope = `bots.${bot.id ?? "<unknown>"}`;
    validateModelFields(source, scope, bot.provider, bot.model);
    validateReasoningEffort(source, scope, bot.reasoningEffort);
  }
}

export async function loadMegrezConfig(explicitWorkspace?: string): Promise<{
  config: MegrezConfig;
  workspace: string;
  loadedFiles: string[];
  configDir: string;
  runtimeDir: string;
}> {
  const runtimeDir = resolveMegrezHome();
  const configDir = resolveMegrezConfigDir();
  const configFile = path.join(configDir, "megrez.yml");
  const loadedFiles: string[] = [];
  const parsed = await readConfigFile(configFile);
  if (parsed) {
    validateMegrezConfig(parsed, configFile);
    loadedFiles.push(configFile);
  }
  const config: MegrezConfig = parsed ?? {};
  const envWorkspace = process.env.MEGREZ_WORKSPACE?.trim();
  const rawWorkspace = explicitWorkspace ?? envWorkspace ?? config.workspace;
  const workspace = rawWorkspace
    ? path.resolve(expandHomePath(rawWorkspace))
    : resolveDefaultWorkspace();
  if (!parsed) {
    const legacyCandidates = Array.from(new Set([
      ...[configDir, runtimeDir].flatMap((dir) => [
        path.join(dir, "config.json"),
        path.join(dir, "megrez.yaml"),
      ]),
      path.join(workspace, ".megrez", "config.json"),
      path.join(workspace, ".megrez", "megrez.yaml"),
      path.join(workspace, ".megrez", "megrez.yml"),
    ]));
    const legacyFound = legacyCandidates.filter((file) => existsSync(file));
    if (legacyFound.length > 0) {
      throw new Error(
        `Legacy Megrez configuration found (${legacyFound.join(", ")}). Only a single megrez.yml at "${configFile}" is supported.`,
      );
    }
  }
  return { config, workspace, loadedFiles, configDir, runtimeDir };
}
