import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { HistoryMessage, ImageAttachment, ReasoningEffort } from "@mizar/sdk";
import type { Context } from "cordis";

import { AGY_RUNTIME, prepareAgyWorkspace } from "./identity/agy.js";
import { expandHomePath } from "./config.js";
import { VALID_REASONING_EFFORTS } from "./bot-config/values.js";
import { Logger, Service } from "./runtime.js";
import type { TurnSink } from "./turn-sink.js";
import type { ActiveSessionMeta } from "./agent/session-context.js";

const logger = new Logger("megrez:agy");

const DROP_ENV_PREFIXES = ["DS_BOT_", "DSH_", "ANTIGRAVITY_", "AGY_", "DEEPSEEK_"];
// agy retries a silent model stream after its 10-minute timeout without sending an ACP update first;
// give 12 minutes of quiet grace so an in-flight retry can land cleanly.
const TURN_IDLE_TIMEOUT_MS = 12 * 60_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const MAX_AGY_PROMPT_BYTES = 160 * 1024;
const MEGREZ_MCP_SERVER_NAME = "megrez";

export interface AgyModelEntry {
  id: string;
  name: string;
  reasoningEfforts: ReasoningEffort[];
  supportsReasoning: boolean;
}

export interface AgyTurnRestrictions {
  hostToolsAllowed: boolean;
  readOnly: boolean;
  restrictToWorkspace: boolean;
  allowedRoots: string[];
  cwd: string;
}

export type AgyPermissionHandler = (req: {
  sessionId: string | null;
  params: Record<string, unknown>;
  options: Array<{ optionId?: string; kind?: string; name?: string }>;
}) => Promise<{ outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } }>;

export interface AgyServiceConfig {
  /** Path or binary name for Antigravity CLI (default: "agy") */
  binaryPath?: string;
  /** Default workspace directory */
  workspace: string;
  /** Idle hibernation timeout in ms for on-demand agy acp process (default: 15 min; 0 disables) */
  idleTimeoutMs?: number;
  /** Per-turn idle timeout in ms without ACP session updates before cancelling (default: 12 min) */
  turnIdleTimeoutMs?: number;
  permissionHandler?: AgyPermissionHandler;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface TrackedToolCall {
  toolCallId: string;
  name: string;
  rawInput?: unknown;
  status?: string;
  _emittedTerminal?: boolean;
}

interface McpBinding {
  id: string;
  sessionId?: string;
  discovery?: ActiveSessionMeta;
}

interface AgentCapabilities {
  loadSession?: boolean;
  mcpCapabilities?: { http?: boolean };
  promptCapabilities?: { image?: boolean };
  _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
}

interface AgySessionSetup {
  systemPrompt?: string;
  profile?: string;
  discovery?: ActiveSessionMeta;
  restrictions?: AgyTurnRestrictions;
}

interface AgySessionRecord {
  catalog?: ReturnType<typeof parseConfigOptions>;
  commands?: Set<string>;
  setup?: AgySessionSetup;
  handoff?: string;
  sessionId: string;
  cwd: string;
  messages: HistoryMessage[];
  nextSeq: number;
  loaded: boolean;
  loading: boolean;
  loadPromise: Promise<void> | null;
  toolCalls: Map<string, TrackedToolCall>;
  activeAssistant: { seq: number; ts: number; role: "assistant"; blocks: Array<Record<string, unknown>> } | null;
}

interface PromptResponse {
  stopReason?: string;
  usage?: Record<string, unknown>;
}

function promptBlocks(text: string, images: ImageAttachment[] = []) {
  const blocks: Array<Record<string, unknown>> = [];
  if (text) blocks.push({ type: "text", text });
  for (const image of images) {
    if (!image.data) throw new Error("Empty image attachment");
    blocks.push({ type: "image", mimeType: image.mediaType || "image/png", data: image.data });
  }
  return blocks;
}

interface ActiveTurnContext {
  sessionId: string;
  cwd: string;
  restrictions?: AgyTurnRestrictions;
  steers: Array<Promise<PromptResponse>>;
  pendingInput?: number;
  cancellation: AbortController;
  waitingApproval?: boolean;
  contextUsed?: number;
  sink?: TurnSink | null;
  step: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  onIdleTimeout: () => void;
}

function cleanAgyEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (DROP_ENV_PREFIXES.some((p) => k.startsWith(p))) continue;
    out[k] = v;
  }
  const extraPaths = [
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".local", "share", "pnpm", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const cur = out.PATH || "";
  const parts = cur.split(":").filter(Boolean);
  for (const p of extraPaths.reverse()) {
    if (!parts.includes(p)) parts.unshift(p);
  }
  out.PATH = parts.join(":");
  return out;
}

function extractUpdateText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => extractUpdateText(c)).filter(Boolean).join("");
  }
  if (content && typeof content === "object") {
    const o = content as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (o.content !== undefined) return extractUpdateText(o.content);
  }
  return "";
}

function extractToolContent(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          if (o.type === "content") return extractUpdateText(o.content);
          if (o.type === "diff") return `diff ${String(o.path ?? "")}\n${String(o.newText ?? "")}`;
          return extractUpdateText(o) || JSON.stringify(o);
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.output === "string") return o.output;
    return JSON.stringify(raw);
  }
  return "";
}

function convertMcpHeaders(raw: unknown): Array<{ name: string; value: string }> {
  if (Array.isArray(raw)) {
    const out: Array<{ name: string; value: string }> = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.name === "string" && typeof entry.value === "string") {
        out.push({ name: entry.name, value: entry.value });
      }
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, value]) => typeof value === "string")
      .map(([name, value]) => ({ name, value: String(value) }));
  }
  return [];
}

function acpEffortToDomain(raw: unknown): ReasoningEffort | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower === "none") return "off";
  return (VALID_REASONING_EFFORTS as readonly string[]).includes(lower)
    ? (lower as ReasoningEffort)
    : null;
}

const READ_ONLY_ACP_KINDS = new Set(["read", "search", "think", "fetch"]);
const WRITE_ACP_KINDS = new Set(["edit", "delete", "move", "execute"]);

function restrictionSignature(restrictions: AgyTurnRestrictions | undefined): string {
  if (!restrictions) return "";
  return JSON.stringify({
    hostToolsAllowed: restrictions.hostToolsAllowed,
    readOnly: restrictions.readOnly,
    restrictToWorkspace: restrictions.restrictToWorkspace,
    cwd: path.resolve(restrictions.cwd),
    allowedRoots: [...restrictions.allowedRoots].map((root) => path.resolve(root)).sort(),
  });
}

function collectAcpPaths(raw: unknown, out: string[]): void {
  if (!raw) return;
  if (Array.isArray(raw)) {
    for (const item of raw) collectAcpPaths(item, out);
    return;
  }
  if (typeof raw !== "object") return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value === "string" &&
      /^(path|file_?path|target_?file|target|directory|cwd|workspace_?root)$/i.test(key)
    ) {
      out.push(value);
      continue;
    }
    if (value && typeof value === "object") collectAcpPaths(value, out);
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function canonicalizePolicyPath(target: string): string | null {
  const abs = path.resolve(target);
  let cursor = abs;
  const suffix: string[] = [];
  while (true) {
    let exists = false;
    try {
      lstatSync(cursor);
      exists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    if (exists) {
      try {
        const real = realpathSync(cursor);
        return suffix.length ? path.join(real, ...suffix.reverse()) : real;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    suffix.push(path.basename(cursor));
    cursor = parent;
  }
}

function resolvePermissionPath(rawPath: string, cwd: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let candidate: string;
  if (/^file:/i.test(trimmed)) {
    try {
      candidate = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return null;
  } else {
    const expanded = expandHomePath(trimmed);
    candidate = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(cwd, expanded);
  }
  return canonicalizePolicyPath(candidate);
}

function permissionAllowedByRestrictions(
  turn: ActiveTurnContext,
  params: Record<string, unknown>,
): boolean {
  const restrictions = turn.restrictions;
  if (!restrictions) return false;
  if (!restrictions.hostToolsAllowed) return false;
  const toolCall = params.toolCall as Record<string, unknown> | undefined;
  const kindRaw = toolCall?.kind ?? params.kind;
  if (typeof kindRaw !== "string") return false;
  const kind = kindRaw.trim().toLowerCase();
  const readOnlyKind = READ_ONLY_ACP_KINDS.has(kind);
  const writeKind = WRITE_ACP_KINDS.has(kind);
  if (!readOnlyKind && !writeKind) return false;
  if (restrictions.readOnly && !readOnlyKind) return false;
  if (!restrictions.restrictToWorkspace) return true;
  if (kind === "execute") return false;
  const paths: string[] = [];
  collectAcpPaths(toolCall?.rawInput, paths);
  collectAcpPaths(params.rawInput, paths);
  collectAcpPaths(toolCall?.locations, paths);
  collectAcpPaths(params.locations, paths);
  if (paths.length === 0) {
    return kind === "search" || kind === "think" || kind === "fetch";
  }
  const realRoots = restrictions.allowedRoots
    .map((root) => canonicalizePolicyPath(root))
    .filter((root): root is string => Boolean(root));
  if (realRoots.length === 0) return false;
  for (const rawPath of paths) {
    const realPath = resolvePermissionPath(rawPath, restrictions.cwd);
    if (!realPath) return false;
    if (!realRoots.some((root) => isWithinRoot(realPath, root))) return false;
  }
  return true;
}

function parseConfigOptions(
  configOptions?: unknown,
  availableModels?: unknown,
): {
  models: AgyModelEntry[];
  efforts: ReasoningEffort[];
  thoughtLevelValues: Partial<Record<ReasoningEffort, string>>;
  currentModel: string | null;
  currentThoughtLevel: ReasoningEffort | null;
} {
  const opts = Array.isArray(configOptions) ? (configOptions as Array<Record<string, unknown>>) : [];
  const findOpt = (cat: string) => opts.find((o) => o.id === cat || o.category === cat);
  const modelOpt = findOpt("model");
  const thoughtOpt = findOpt("thought_level");

  const efforts: ReasoningEffort[] = [];
  const thoughtLevelValues: Partial<Record<ReasoningEffort, string>> = {};
  if (Array.isArray(thoughtOpt?.options)) {
    for (const o of thoughtOpt.options as Array<unknown>) {
      const rawValue = String(
        o && typeof o === "object"
          ? (o as Record<string, unknown>).value ?? (o as Record<string, unknown>).id ?? ""
          : o ?? "",
      ).trim();
      const domain = acpEffortToDomain(rawValue);
      if (!domain) continue;
      if (!efforts.includes(domain)) {
        efforts.push(domain);
        thoughtLevelValues[domain] = rawValue;
      }
    }
  }

  let models: AgyModelEntry[] = [];
  if (Array.isArray(modelOpt?.options) && modelOpt.options.length > 0) {
    models = (modelOpt.options as Array<Record<string, unknown>>)
      .map((o) => {
        const id = String(o?.value ?? o?.id ?? "");
        return {
          id,
          name: String(o?.name ?? id),
          reasoningEfforts: efforts,
          supportsReasoning: efforts.length > 0,
        };
      })
      .filter((m) => m.id);
  } else if (Array.isArray(availableModels) && availableModels.length > 0) {
    models = (availableModels as Array<Record<string, unknown>>)
      .map((m) => {
        const id = String(m?.modelId ?? m?.id ?? "");
        return {
          id,
          name: String(m?.name ?? id),
          reasoningEfforts: efforts,
          supportsReasoning: efforts.length > 0,
        };
      })
      .filter((m) => m.id);
  }

  return {
    models,
    efforts,
    thoughtLevelValues,
    currentModel: modelOpt?.currentValue ? String(modelOpt.currentValue) : null,
    currentThoughtLevel: acpEffortToDomain(thoughtOpt?.currentValue),
  };
}

export function trimAgyPromptToBudget(noticeText: string, inputText: string, maxBytes = MAX_AGY_PROMPT_BYTES): string {
  const notices = noticeText.trim();
  const input = inputText.trim();
  if (!notices) return input;
  const inputBytes = Buffer.byteLength(input, "utf8");
  const budgetForNotices = maxBytes - inputBytes - (input ? 256 : 64);
  if (budgetForNotices <= 0) return input;
  const joinWithInput = (noticeBody: string) =>
    input ? `${noticeBody}\n\n${input}` : noticeBody;
  if (Buffer.byteLength(notices, "utf8") <= budgetForNotices) {
    return joinWithInput(notices);
  }
  const sections = notices.split("\n\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = sections.length - 1; i >= 0; i -= 1) {
    const part = sections[i]!;
    const partBytes = Buffer.byteLength(part, "utf8") + (kept.length ? 2 : 0);
    if (used + partBytes > budgetForNotices) {
      if (kept.length === 0) {
        const buf = Buffer.from(part, "utf8");
        kept.unshift(`… [trimmed older context]\n${buf.subarray(Math.max(0, buf.length - budgetForNotices)).toString("utf8")}`);
      }
      break;
    }
    kept.unshift(part);
    used += partBytes;
  }
  return joinWithInput(kept.join("\n\n"));
}

export interface AgyRunTurnResult {
  reason: "completed" | "cancelled" | "error" | "refusal" | "max_tokens" | "max_turn_requests";
  text: string;
  error?: string;
}

/**
 * First-class `agy acp` backend service for Megrez bots (`engine: "agy"`).
 *
 * Lazily spawns the machine's authenticated `agy acp` process on first use, exposes Megrez's
 * registered memory & federation tools over an in-process localhost MCP server, and streams
 * ACP session updates into Megrez's TurnSink and structured HistoryMessage log.
 */
export class AgyService extends Service<AgyServiceConfig> {
  static readonly inject = { optional: ["health", "mizar"] };

  private proc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly sessions = new Map<string, AgySessionRecord>();
  private readonly activeTurns = new Map<string, ActiveTurnContext>();
  private readonly restrictionsBySession = new Map<string, AgyTurnRestrictions>();
  private readonly mcpSessionBindings = new Map<string, McpBinding>();
  private idleHibernateTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleTimeoutMs: number;
  private readonly turnIdleTimeoutMs: number;
  private stdoutBuf = "";
  private stderrBuf = "";
  private stopping = false;

  private mcpServer: http.Server | null = null;
  private mcpUrl: string | null = null;

  agentVersion = "acp";
  private capabilities?: AgentCapabilities;
  private nativeSteer = false;
  private catalog = parseConfigOptions();

  sessionCatalog(sessionId?: string) {
    return (sessionId && this.sessions.get(sessionId)?.catalog) || this.catalog;
  }

  supportsSteer(sessionId?: string, images = false): boolean {
    if (!this.nativeSteer || (images && !this.capabilities?.promptCapabilities?.image)) return false;
    if (!sessionId) return true;
    const turn = this.activeTurns.get(sessionId);
    return Boolean(turn && !turn.cancellation.signal.aborted && !turn.waitingApproval);
  }

  supportsCompact(sessionId: string) {
    const rec = this.sessions.get(sessionId);
    return Boolean(rec?.loaded && rec.commands?.has("compact"));
  }

  releaseSession(sessionId: string) {
    if (this.activeTurns.has(sessionId)) return;
    this.sessions.delete(sessionId);
    this.usageBySession.delete(sessionId);
    this.restrictionsBySession.delete(sessionId);
    for (const [key, binding] of this.mcpSessionBindings) {
      if (binding.sessionId === sessionId) this.mcpSessionBindings.delete(key);
    }
  }

  private readonly usageBySession = new Map<string, { usedTokens: number; contextWindow: number }>();
  private readonly usageListeners = new Set<
    (sessionId: string, info: { usedTokens: number; contextWindow: number }) => void
  >();
  private lastKnownContextWindow = 1_048_576;

  get defaultContextWindow(): number {
    return this.lastKnownContextWindow;
  }

  onUsageUpdate(
    fn: (sessionId: string, info: { usedTokens: number; contextWindow: number }) => void,
  ): () => void {
    this.usageListeners.add(fn);
    return () => this.usageListeners.delete(fn);
  }

  private recordUsage(
    sessionId: string,
    turn: ActiveTurnContext | null,
    usage: Record<string, unknown> = {},
    update?: Record<string, unknown>,
  ): void {
    const prev = this.usageBySession.get(sessionId);
    const size = Number(update?.size ?? usage.contextWindow ?? usage.context_window);
    const contextWindow = Number.isFinite(size) && size > 0
      ? size
      : prev?.contextWindow ?? this.lastKnownContextWindow;
    const used = Number(update?.used ?? usage.used);
    const current = Number.isFinite(used) && used >= 0 ? used : turn?.contextUsed;
    if (turn) turn.contextUsed = current;

    const input = usage.inputTokens ?? usage.input_tokens;
    const output = usage.outputTokens ?? usage.output_tokens;
    const sum = Number(input ?? 0) + Number(output ?? 0);
    const hasTokens = (input != null || output != null) && Number.isFinite(sum) && sum >= 0;
    const usedTokens = current ?? (hasTokens ? sum : prev?.usedTokens ?? 0);
    const info = { usedTokens, contextWindow };
    this.lastKnownContextWindow = contextWindow;
    this.usageBySession.set(sessionId, info);
    this.emitUsageUpdate(sessionId, info);
  }

  private emitUsageUpdate(
    sessionId: string,
    info: { usedTokens: number; contextWindow: number },
  ): void {
    for (const fn of this.usageListeners) {
      try {
        fn(sessionId, info);
      } catch {
        // ignore listener errors
      }
    }
  }

  constructor(ctx: Context, config: AgyServiceConfig) {
    super(ctx, "agy", false);
    this.config = config;
    this.idleTimeoutMs = config.idleTimeoutMs ?? 15 * 60_000;
    this.turnIdleTimeoutMs =
      config.turnIdleTimeoutMs && config.turnIdleTimeoutMs > 0
        ? config.turnIdleTimeoutMs
        : TURN_IDLE_TIMEOUT_MS;
  }

  private clearAllActiveTurns(): void {
    for (const turn of this.activeTurns.values()) {
      turn.cancellation.abort();
      if (turn.idleTimer) {
        clearTimeout(turn.idleTimer);
        turn.idleTimer = null;
      }
    }
    this.activeTurns.clear();
  }

  private touchIdleHibernation(): void {
    if (this.idleHibernateTimer) {
      clearTimeout(this.idleHibernateTimer);
      this.idleHibernateTimer = null;
    }
    if (!this.idleTimeoutMs || this.idleTimeoutMs <= 0 || this.stopping) return;
    if (this.activeTurns.size > 0) return;
    this.idleHibernateTimer = setTimeout(() => {
      this.idleHibernateTimer = null;
      if (this.activeTurns.size > 0 || !this.isRunning) return;
      logger.info(`Hibernating idle agy acp process after ${Math.round(this.idleTimeoutMs / 60_000)}m of inactivity`);
      void this.shutdownProcess();
    }, this.idleTimeoutMs);
    this.idleHibernateTimer.unref?.();
  }

  protected async start(): Promise<void> {
    this.ctx.root.on("dispose", () => {
      this.stopping = true;
    });
  }

  protected async stop(): Promise<void> {
    this.stopping = true;
    await this.shutdownProcess();
    await this.stopMcpServer();
  }

  get isRunning(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.stdin?.writable);
  }

  isSessionActive(sessionId?: string | null): boolean {
    return Boolean(sessionId && this.activeTurns.has(sessionId));
  }

  setSessionRestrictions(
    sessionId: string,
    restrictions: AgyTurnRestrictions | undefined,
  ): void {
    if (restrictions) this.restrictionsBySession.set(sessionId, restrictions);
    else this.restrictionsBySession.delete(sessionId);
  }

  supportsHttpMcp(): boolean {
    return Boolean(!this.capabilities || this.capabilities.mcpCapabilities?.http);
  }

  private async externalMcpServers(): Promise<Array<Record<string, unknown>>> {
    const mizar = (this.ctx as unknown as {
      mizar?: {
        mcp?: {
          buildMergedServers(): Promise<{ servers: Record<string, unknown> }>;
        };
      };
    }).mizar;
    if (!mizar?.mcp) return [];
    const { servers } = await mizar.mcp.buildMergedServers();
    const out: Array<Record<string, unknown>> = [];
    for (const [name, rawCfg] of Object.entries(servers)) {
      if (name === MEGREZ_MCP_SERVER_NAME) {
        throw new Error(
          `MCP server "${name}" conflicts with the Megrez in-process MCP server`,
        );
      }
      const cfg = (rawCfg ?? {}) as Record<string, unknown>;
      const url = typeof cfg.url === "string" ? cfg.url.trim() : "";
      if (!url) continue;
      const headers = convertMcpHeaders(cfg.headers);
      out.push({
        type: "http",
        name,
        url,
        ...(headers.length ? { headers } : {}),
      });
    }
    return out;
  }

  isSessionLoaded(
    sessionId: string,
    profile: string,
    restrictions?: AgyTurnRestrictions,
  ): boolean {
    const rec = this.sessions.get(sessionId);
    return Boolean(
      rec?.loaded &&
        rec.setup?.profile === profile &&
        restrictionSignature(rec.setup?.restrictions) === restrictionSignature(restrictions),
    );
  }

  async applyTurnRestrictions(
    sessionId: string,
    restrictions: AgyTurnRestrictions,
  ): Promise<void> {
    const rec = this.sessions.get(sessionId);
    if (!rec) throw new Error("Antigravity session record not found");
    if (restrictionSignature(rec.setup?.restrictions) === restrictionSignature(restrictions)) {
      this.restrictionsBySession.set(sessionId, restrictions);
      return;
    }
    if (this.isSessionActive(sessionId)) {
      throw new Error("Cannot change Antigravity session restrictions while a turn is active");
    }
    if (this.capabilities && !this.capabilities.loadSession) {
      throw new Error("Antigravity cannot apply changed session restrictions (session/load unsupported); start a new Part");
    }
    const setup: AgySessionSetup = { ...(rec.setup ?? {}), restrictions };
    await this.setupSession("session/load", { sessionId, cwd: rec.cwd }, setup, rec.handoff);
    rec.setup = setup;
    rec.loaded = true;
    this.restrictionsBySession.set(sessionId, restrictions);
  }

  getContextPressure(sessionId?: string | null): { estimatedTokens: number; contextWindow: number } {
    const usage = sessionId ? this.usageBySession.get(sessionId) : undefined;
    return {
      estimatedTokens: usage?.usedTokens ?? 0,
      contextWindow: usage?.contextWindow ?? this.lastKnownContextWindow,
    };
  }

  async restart(): Promise<void> {
    await this.shutdownProcess();
    this.sessions.clear();
    await this.ensureStarted();
  }

  private async ensureMcpServer(): Promise<void> {
    if (this.mcpServer && this.mcpUrl) return;
    const server = http.createServer((req, res) => {
      void this.handleMcpHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind Megrez in-process MCP server");
    }
    this.mcpServer = server;
    this.mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;
  }

  private async stopMcpServer(): Promise<void> {
    const srv = this.mcpServer;
    this.mcpServer = null;
    this.mcpUrl = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  private async handleMcpHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const binding = this.mcpSessionBindings.get(req.headers.authorization ?? "");
    if (!binding) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    const bindingHeader = req.headers["x-megrez-session-binding"];
    if (typeof bindingHeader !== "string" || bindingHeader !== binding.id) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_session_binding" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    const reply = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    };
    const fail = (code: number, message: string) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code, message } }));
    };

    try {
      if (body.method === "initialize") {
        return reply({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: MEGREZ_MCP_SERVER_NAME, version: "1.0.0" },
        });
      }
      const sid = binding.sessionId && this.isSessionActive(binding.sessionId) ? binding.sessionId : null;
      if (body.method === "tools/list") {
        const scope = sid
          ? this.ctx.sessionContext.get("agy", sid) ?? binding.discovery
          : binding.discovery;
        if (!scope) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_session_binding" }));
          return;
        }
        const defs = this.ctx.agentTools.visible(scope);
        const tools = defs
          .map((d) => ({
            name: d.name,
            description: d.description,
            inputSchema: d.parameters ?? { type: "object", properties: {} },
          }));
        return reply({ tools });
      }
      if (body.method === "tools/call") {
        if (!sid || !this.ctx.sessionContext.get("agy", sid)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_session_binding" }));
          return;
        }
        const name = String(body.params?.name ?? "");
        const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
        const out = await this.ctx.agentTools.invoke("agy", {
          callId: crypto.randomUUID(), sessionId: sid, name, args,
        }, async () => {});
        return reply({
          content: [{ type: "text", text: out.text ?? "" }],
          isError: Boolean(out.isError),
        });
      }
      return fail(-32601, `Method not found: ${body.method}`);
    } catch (err) {
      return fail(-32603, err instanceof Error ? err.message : String(err));
    }
  }

  private async setupSession(
    method: "session/new" | "session/load",
    params: { cwd: string; sessionId?: string },
    setup: AgySessionSetup,
    handoff?: string,
  ) {
    const { systemPrompt, discovery, restrictions } = setup;
    if (systemPrompt && !this.capabilities?._meta?.antigravity?.systemPrompt?.append) {
      throw new Error("Antigravity ACP does not support system prompt append; cannot apply the Bot identity");
    }
    const _meta = systemPrompt ? { antigravity: { systemPrompt: { append: systemPrompt } } } : undefined;
    const auth = "Bearer " + crypto.randomBytes(32).toString("hex");
    const binding: McpBinding = { id: crypto.randomUUID(), discovery };
    this.mcpSessionBindings.set(auth, binding);
    const mcpServers: Array<Record<string, unknown>> = [];
    try {
      if (this.supportsHttpMcp()) {
        if (this.mcpUrl) {
          mcpServers.push({
            type: "http",
            name: MEGREZ_MCP_SERVER_NAME,
            url: this.mcpUrl,
            headers: [
              { name: "Authorization", value: auth },
              { name: "X-Megrez-Session-Binding", value: binding.id },
            ],
          });
        }
        const externalAllowed = Boolean(
          restrictions &&
            restrictions.hostToolsAllowed &&
            !restrictions.readOnly &&
            !restrictions.restrictToWorkspace,
        );
        if (externalAllowed) {
          for (const server of await this.externalMcpServers()) {
            mcpServers.push(server);
          }
        }
      }
      const reply = await this.acpRequest(method, { ...params, mcpServers, _meta }, 30_000) as { sessionId?: string } | null;
      const sessionId = params.sessionId ?? reply?.sessionId;
      if (!sessionId) throw new Error("agy acp session/new returned no sessionId");
      binding.sessionId = sessionId;
      const rec = this.ensureSessionRecord(sessionId, params.cwd);
      for (const [key, previous] of this.mcpSessionBindings) {
        if (previous !== binding && previous.sessionId === sessionId) this.mcpSessionBindings.delete(key);
      }
      rec.setup = setup;
      rec.handoff = rec.messages.length ? undefined : handoff;
      this.updateCatalogFromReply(rec, reply);
      return sessionId;
    } finally {
      binding.discovery = undefined;
      if (!binding.sessionId || !mcpServers.length) this.mcpSessionBindings.delete(auth);
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.isRunning) return;
    this.startPromise = this.spawnAcp().catch(async (err) => {
      await this.shutdownProcess();
      throw err;
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnAcp(): Promise<void> {
    await this.ensureMcpServer();
    const cwd = prepareAgyWorkspace();

    const bin = this.config.binaryPath || process.env.AGY_BIN || "agy";
    this.stderrBuf = "";
    this.stdoutBuf = "";

    const proc = spawn(bin, ["acp", "--agent", AGY_RUNTIME], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: cleanAgyEnv(process.env),
    });
    this.proc = proc;

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.stderrBuf += `\nspawn error: ${err.message}`;
      this.clearAllActiveTurns();
      this.mcpSessionBindings.clear();
      this.rejectAllPending(new Error(`Failed to spawn "${bin} acp": ${err.message}`));
    });

    proc.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString("utf8");
      let nl: number;
      while ((nl = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        this.handleStdoutLine(line);
      }
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderrBuf = (this.stderrBuf + chunk.toString("utf8")).slice(-8192);
    });

    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (this.idleHibernateTimer) {
        clearTimeout(this.idleHibernateTimer);
        this.idleHibernateTimer = null;
      }
      this.clearAllActiveTurns();
      this.mcpSessionBindings.clear();
      this.rejectAllPending(
        new Error(`agy acp exited (${code ?? signal ?? "unknown"}): ${this.stderrBuf.trim()}`),
      );
      // Clear loaded flags so sessions reload via session/load on next turn after respawn.
      for (const rec of this.sessions.values()) {
        rec.loaded = false;
        rec.loadPromise = null;
      }
      if (!this.stopping) {
        logger.warn(`agy acp exited (code=${code}, signal=${signal})`);
      }
    });

    const initRes = (await this.acpRequest(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "megrez", version: "1.0.0" },
      },
      15_000,
    )) as { agentInfo?: { name?: string; version?: string }; protocolVersion?: number; agentCapabilities?: AgentCapabilities } | null;
    if (!initRes || (initRes.protocolVersion !== undefined && initRes.protocolVersion !== 1)) {
      throw new Error("Antigravity did not negotiate ACP v1");
    }
    this.capabilities = initRes.agentCapabilities ?? {};
    this.nativeSteer = initRes.agentInfo?.name === "Antigravity ACP Server";
    this.catalog = parseConfigOptions();
    this.agentVersion = initRes?.agentInfo?.version ? `agy ${initRes.agentInfo.version}` : "agy acp";
    this.touchIdleHibernation();
    logger.info(`Antigravity ACP ready (${this.agentVersion})`);
  }

  private async shutdownProcess(): Promise<void> {
    if (this.idleHibernateTimer) {
      clearTimeout(this.idleHibernateTimer);
      this.idleHibernateTimer = null;
    }
    const proc = this.proc;
    this.proc = null;
    this.clearAllActiveTurns();
    this.mcpSessionBindings.clear();
    this.rejectAllPending(new Error("agy acp shutdown"));
    for (const rec of this.sessions.values()) {
      rec.loaded = false;
      rec.loadPromise = null;
    }
    if (proc && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private sendRaw(obj: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) {
      throw new Error("agy acp process is not running");
    }
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  private acpNotify(method: string, params: Record<string, unknown>): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private acpRequest(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error("agy acp process is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`agy acp timeout (${method}) after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleStdoutLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // Reverse JSON-RPC request from agy acp (e.g. session/request_permission)
    if (typeof msg.method === "string" && msg.id !== undefined) {
      void this.handleReverseRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>)
        .catch((err) => logger.warn("ACP response failed: " + String(err)));
      return;
    }

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === "object") {
        const e = msg.error as { message?: string; code?: number };
        entry.reject(new Error(e.message || `agy acp error (${e.code ?? -1})`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string") {
      this.handleNotification(msg.method, (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private async handleReverseRequest(id: unknown, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === "session/request_permission") {
      const sid = typeof params.sessionId === "string" ? params.sessionId : "";
      const turn = this.activeTurns.get(sid);
      if (turn) this.resetTurnIdleTimer(turn);
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; kind?: string; name?: string }>)
        : [];
      const proc = this.proc;
      const handler = this.config.permissionHandler;
      const ask = turn?.sink?.requestApproval;
      const once = options.find((o) => o?.kind === "allow_once" && o.optionId);
      let result: Awaited<ReturnType<AgyPermissionHandler>> = { outcome: { outcome: "cancelled" } };
      if (turn && !turn.waitingApproval && !turn.cancellation?.signal.aborted && (handler || (ask && once)) && permissionAllowedByRestrictions(turn, params)) {
        turn.waitingApproval = true;
        const requestId = String(id);
        const tool = params.toolCall as { title?: string; rawInput?: unknown } | undefined;
        const reason = tool?.title ?? String(params.title ?? params.toolName ?? "Permission required");
        turn.sink?.onApprovalRequired?.({ sessionId: sid, requestId, reason });
        let approved = false;
        try {
          let selected: string | undefined;
          if (handler) {
            const { outcome } = await handler({ sessionId: sid, params, options });
            if (outcome.outcome === "selected") selected = outcome.optionId;
          } else if (ask && once?.optionId) {
            const signal = AbortSignal.any([turn.cancellation.signal, AbortSignal.timeout(60_000)]);
            const detail = tool?.rawInput === undefined ? reason : reason + " " + JSON.stringify(tool.rawInput);
            if (await ask(detail, signal) && !signal.aborted) {
              selected = once.optionId;
            }
          }
          if (selected && this.activeTurns.get(sid) === turn && !turn.cancellation?.signal.aborted) {
            const choice = options.find((o) => o?.optionId === selected);
            if (choice) {
              result = { outcome: { outcome: "selected", optionId: selected } };
              approved = choice.kind === "allow_once" || choice.kind === "allow_always";
            }
          }
        } catch {
          result = { outcome: { outcome: "cancelled" } };
        } finally {
          turn.waitingApproval = false;
          if (this.activeTurns.get(sid) === turn) {
            this.resetTurnIdleTimer(turn);
            turn.sink?.onApprovalResolved?.({ sessionId: sid, requestId, approved });
          }
        }
      }
      if (proc === this.proc) this.sendRaw({ jsonrpc: "2.0", id, result });
      return;
    }
    this.sendRaw({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  private resetTurnIdleTimer(turn: ActiveTurnContext): void {
    if (turn.idleTimer) {
      clearTimeout(turn.idleTimer);
      turn.idleTimer = null;
    }
    if (this.activeTurns.get(turn.sessionId) !== turn) return;
    turn.idleTimer = setTimeout(() => {
      turn.idleTimer = null;
      if (this.activeTurns.get(turn.sessionId) !== turn) return;
      turn.onIdleTimeout();
    }, this.turnIdleTimeoutMs);
  }

  private ensureSessionRecord(sessionId: string, cwd?: string): AgySessionRecord {
    let rec = this.sessions.get(sessionId);
    if (!rec) {
      rec = {
        sessionId,
        cwd: cwd || path.resolve(expandHomePath(this.config.workspace)),
        messages: [],
        nextSeq: 1,
        loaded: false,
        loading: false,
        loadPromise: null,
        toolCalls: new Map(),
        activeAssistant: null,
      };
      this.sessions.set(sessionId, rec);
    } else if (cwd) {
      rec.cwd = cwd;
    }
    return rec;
  }

  private pushMessage(rec: AgySessionRecord, partial: Record<string, unknown>): HistoryMessage {
    const msg: HistoryMessage = {
      seq: rec.nextSeq++,
      ts: Date.now(),
      role: String(partial.role ?? "assistant"),
      ...partial,
    };
    rec.messages.push(msg);
    return msg;
  }

  private updateCatalogFromReply(rec: AgySessionRecord, reply: unknown) {
    const r = reply as { configOptions?: unknown; models?: { availableModels?: unknown; currentModelId?: string } } | null;
    if (!Array.isArray(r?.configOptions) && !r?.models) return;
    const parsed = parseConfigOptions(r.configOptions, r.models?.availableModels);
    parsed.currentModel ??= r.models?.currentModelId ?? null;
    rec.catalog = parsed;
    if (parsed.models.length && !this.catalog.models.length) {
      this.catalog = { ...parsed, currentModel: null, currentThoughtLevel: null };
    }
  }

  private async configureSession(rec: AgySessionRecord, model?: string, effort?: ReasoningEffort) {
    if (model && rec.catalog?.currentModel !== model) {
      const reply = await this.acpRequest("session/set_config_option", { sessionId: rec.sessionId, configId: "model", value: model }, 15_000);
      this.updateCatalogFromReply(rec, reply);
      if (rec.catalog?.currentModel !== model) throw new Error("Antigravity did not confirm model=" + model);
    }
    if (effort && rec.catalog?.currentThoughtLevel !== effort) {
      if (!rec.catalog?.efforts.includes(effort)) {
        throw new Error("Antigravity does not advertise thought_level=" + effort);
      }
      const value = rec.catalog.thoughtLevelValues[effort];
      if (!value) throw new Error("Antigravity thought_level=" + effort + " has no ACP wire value");
      const reply = await this.acpRequest("session/set_config_option", { sessionId: rec.sessionId, configId: "thought_level", value }, 15_000);
      this.updateCatalogFromReply(rec, reply);
      if (rec.catalog?.currentThoughtLevel !== effort) throw new Error("Antigravity did not confirm thought_level=" + effort);
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sid) return;
    const rec = this.ensureSessionRecord(sid);
    const update = (params.update ?? {}) as Record<string, unknown>;
    const kind = String(update.sessionUpdate ?? "");

    const turn = this.activeTurns.get(sid) ?? null;
    const liveTurn = turn && !rec.loading ? turn : null;
    if (liveTurn && kind) this.resetTurnIdleTimer(liveTurn);

    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.updateCatalogFromReply(rec, update);
      return;
    }

    if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      rec.commands = new Set(update.availableCommands.map((cmd) => String(cmd?.name ?? "")));
      return;
    }

    if (kind === "user_message_chunk") {
      const text = extractUpdateText(update.content);
      if (text) {
        const last = rec.messages[rec.messages.length - 1];
        if (last && last.role === "user" && rec.loading) {
          last.content = `${last.content ?? ""}${text}`;
        } else {
          this.pushMessage(rec, { role: "user", content: text });
        }
        rec.activeAssistant = null;
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractUpdateText(update.content);
      if (!text) return;
      if (!rec.activeAssistant) {
        rec.activeAssistant = this.pushMessage(rec, { role: "assistant", blocks: [] }) as AgySessionRecord["activeAssistant"];
      }
      const blocks = rec.activeAssistant!.blocks;
      const last = blocks[blocks.length - 1];
      if (last && last.type === "reasoning") last.text = `${String(last.text ?? "")}${text}`;
      else blocks.push({ type: "reasoning", text });
      liveTurn?.sink?.onReasoningDelta?.(text);
      return;
    }

    if (kind === "agent_message_chunk") {
      const text = extractUpdateText(update.content);
      if (!text) return;
      if (!rec.activeAssistant) {
        rec.activeAssistant = this.pushMessage(rec, { role: "assistant", blocks: [] }) as AgySessionRecord["activeAssistant"];
      }
      const blocks = rec.activeAssistant!.blocks;
      const last = blocks[blocks.length - 1];
      if (last && last.type === "text") last.text = `${String(last.text ?? "")}${text}`;
      else blocks.push({ type: "text", text });
      liveTurn?.sink?.onTextDelta?.(text);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = String(update.toolCallId ?? `tc-${Date.now()}`);
      const prev = rec.toolCalls.get(callId);
      const rawInput = update.rawInput !== undefined ? update.rawInput : prev?.rawInput;
      const summaryTitle =
        rawInput && typeof rawInput === "object" && typeof (rawInput as Record<string, unknown>).toolSummary === "string"
          ? String((rawInput as Record<string, unknown>).toolSummary)
          : null;
      const name = String(update.name ?? update.toolName ?? prev?.name ?? summaryTitle ?? update.title ?? "tool");
      const merged: TrackedToolCall = {
        ...(prev ?? { toolCallId: callId, name }),
        toolCallId: callId,
        name,
        rawInput,
        status: typeof update.status === "string" ? update.status : prev?.status,
      };
      rec.toolCalls.set(callId, merged);

      if (!prev) {
        if (!rec.activeAssistant) {
          rec.activeAssistant = this.pushMessage(rec, { role: "assistant", blocks: [] }) as AgySessionRecord["activeAssistant"];
        }
        rec.activeAssistant!.blocks.push({
          type: "tool-call",
          id: callId,
          name,
          arguments: rawInput ?? {},
        });
        if (liveTurn?.sink) {
          liveTurn.sink.onStepEnd?.({
            sessionId: sid,
            turn: 1,
            step: liveTurn.step,
            provider: "agy",
            model: rec.catalog?.currentModel ?? null,
            outcome: "tool_calls",
            usage: null,
            tsMs: Date.now(),
          });
          liveTurn.step += 1;
          liveTurn.sink.onToolCall?.({
            sessionId: sid,
            callId,
            name,
            arguments:
              rawInput !== undefined
                ? typeof rawInput === "string"
                  ? rawInput
                  : JSON.stringify(rawInput)
                : "{}",
          });
        }
      }

      const terminal = merged.status === "completed" || merged.status === "failed";
      if (prev && !terminal && liveTurn?.sink?.onToolUpdate) {
        const preview = extractToolContent(update.content ?? update.rawOutput ?? "");
        liveTurn.sink.onToolUpdate({
          sessionId: sid,
          toolCallId: callId,
          name,
          preview,
          details: {},
        });
      }
      if (terminal && !merged._emittedTerminal) {
        merged._emittedTerminal = true;
        const isError = merged.status === "failed";
        const content = extractToolContent(update.content ?? update.rawOutput ?? "");
        this.pushMessage(rec, {
          role: "toolResult",
          toolCallId: callId,
          name,
          is_error: isError,
          content,
        });
        rec.activeAssistant = null;
        liveTurn?.sink?.onToolResult?.({
          sessionId: sid,
          toolCallId: callId,
          name,
          content,
          isError,
          blocked: false,
          details: {},
        });
      }
      return;
    }

    if (kind === "usage_update") {
      const meta = update._meta as Record<string, unknown> | undefined;
      const agyMeta = meta?.antigravity as Record<string, unknown> | undefined;
      const nested = (
        update.usage && typeof update.usage === "object"
          ? update.usage
          : agyMeta?.turnUsage && typeof agyMeta.turnUsage === "object"
            ? agyMeta.turnUsage
            : undefined
      ) as Record<string, unknown> | undefined;
      this.recordUsage(sid, liveTurn, nested, update);
      return;
    }
  }

  async createSession(opts: AgySessionSetup & { cwd: string; handoff?: string }): Promise<{ sessionId: string }> {
    await this.ensureStarted();
    const cwd = path.resolve(expandHomePath(opts.cwd));
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    const { systemPrompt, profile, discovery, restrictions } = opts;
    const sid = await this.setupSession("session/new", { cwd }, { systemPrompt, profile, discovery, restrictions }, opts.handoff);
    const rec = this.ensureSessionRecord(sid, cwd);
    rec.loaded = true;
    return { sessionId: sid };
  }

  async ensureSessionLoaded(opts: AgySessionSetup & { sessionId: string; cwd: string; handoff?: string }): Promise<void> {
    await this.ensureStarted();
    const cwd = path.resolve(expandHomePath(opts.cwd));
    const rec = this.ensureSessionRecord(opts.sessionId, cwd);
    while (rec.loadPromise) await rec.loadPromise;
    const sameRestrictions =
      opts.restrictions === undefined ||
      restrictionSignature(opts.restrictions) === restrictionSignature(rec.setup?.restrictions);
    if (
      rec.loaded &&
      (!opts.systemPrompt || opts.systemPrompt === rec.setup?.systemPrompt) &&
      (!opts.profile || opts.profile === rec.setup?.profile) &&
      sameRestrictions
    ) return;
    if (this.isSessionActive(opts.sessionId)) throw new Error("Cannot refresh an active Antigravity session; start a new Part or reopen it after the turn finishes");
    const setup = opts.systemPrompt
      ? { systemPrompt: opts.systemPrompt, profile: opts.profile, discovery: opts.discovery, restrictions: opts.restrictions ?? rec.setup?.restrictions }
      : { ...(rec.setup ?? {}), restrictions: opts.restrictions ?? rec.setup?.restrictions };

    if (this.capabilities && !this.capabilities.loadSession) {
      throw new Error("Antigravity cannot refresh identity/hook/skills in this session (session/load unsupported); start a new Part to apply changes");
    }
    rec.loaded = false;
    rec.catalog = undefined;
    rec.commands = undefined;
    rec.messages = [];
    rec.nextSeq = 1;
    rec.toolCalls.clear();
    rec.activeAssistant = null;
    rec.loading = true;

    const task = (async () => {
      try {
        await this.setupSession("session/load", { sessionId: opts.sessionId, cwd }, setup, opts.handoff ?? rec.handoff);
        rec.loaded = true;
      } finally {
        rec.loading = false;
        rec.activeAssistant = null;
        rec.loadPromise = null;
      }
    })();
    rec.loadPromise = task;
    return task;
  }

  async listModels(cwd?: string): Promise<AgyModelEntry[]> {
    if (this.catalog.models.length > 0) return this.catalog.models;
    try {
      await this.ensureStarted();
      if (this.catalog.models.length === 0) {
        // Probe a lightweight session/new once to populate ACP configOptions/availableModels.
        await this.createSession({ cwd: cwd || this.config.workspace });
      }
    } catch (err) {
      logger.warn(`Failed to probe agy model catalog: ${err instanceof Error ? err.message : String(err)}`);
    }
    return this.catalog.models;
  }

  async getSessionHistory(opts: {
    sessionId: string;
    cwd: string;
    limit?: number;
    loadedOnly?: boolean;
  }): Promise<{ messages: HistoryMessage[]; lastSeq: number } | null> {
    const rec = this.sessions.get(opts.sessionId);
    if (opts.loadedOnly && !rec?.loaded) return null;
    if (!rec || (!rec.loaded && rec.messages.length === 0)) {
      await this.ensureSessionLoaded({ sessionId: opts.sessionId, cwd: opts.cwd });
    }
    const messages = this.sessions.get(opts.sessionId)?.messages ?? [];
    const pending = this.activeTurns.get(opts.sessionId)?.pendingInput;
    const all = pending === undefined ? messages : messages.slice(0, pending);
    const limit = Math.max(1, opts.limit ?? 120);
    const slice = all.slice(-limit);
    const lastSeq = all.length > 0 ? Number(all[all.length - 1]!.seq ?? all.length) : 0;
    return { messages: slice, lastSeq };
  }

  async steerTurn(sessionId: string, text: string, images?: ImageAttachment[], metadata?: Record<string, unknown>): Promise<"accepted" | "rejected" | "injection_failed"> {
    const turn = this.activeTurns.get(sessionId);
    const rec = this.sessions.get(sessionId);
    if (!turn || !rec || turn.pendingInput !== undefined || !this.supportsSteer(sessionId, Boolean(images?.length))) return "rejected";
    const prompt = promptBlocks(text, images);
    if (!prompt.length) return "rejected";
    this.resetTurnIdleTimer(turn);
    const index = rec.messages.length;
    turn.pendingInput = index;
    rec.activeAssistant = null;
    const input = this.pushMessage(rec, { role: "user", content: text, metadata, ...(images?.length ? { images } : {}) });
    const pending = this.acpRequest("session/prompt", { sessionId, prompt }, 0) as Promise<PromptResponse>;
    turn.steers.push(pending);
    try {
      const result = await pending;
      if (result.stopReason === "end_turn") {
        turn.sink?.onSteerApplied?.({ sessionId, turn: 1, seq: input.seq, text, tsMs: input.ts, images });
        return "accepted";
      }
      return "injection_failed";
    } finally {
      turn.pendingInput = undefined;
    }
  }

  async compactSession(sessionId: string, cwd: string) {
    const rec = this.sessions.get(sessionId);
    if (!rec?.loaded || !rec.commands?.has("compact")) return "Antigravity has not advertised /compact for this session.";
    if (rec.handoff) return "Send a message before compacting this Antigravity session.";
    const result = await this.runTurn({ sessionId, cwd, input: "/compact" });
    if (result.error) throw new Error(result.error);
    return result.text || "Antigravity /compact: " + result.reason;
  }

  async cancelTurn(sessionId: string): Promise<boolean> {
    if (!this.isRunning) return false;
    try {
      this.activeTurns.get(sessionId)?.cancellation.abort();
      this.acpNotify("session/cancel", { sessionId });
      return true;
    } catch {
      return false;
    }
  }

  async runTurn(opts: {
    sessionId: string;
    cwd: string;
    input: string;
    notices?: string;
    origin?: string;
    reminderNotice?: { source: string; text: string };
    images?: ImageAttachment[];
    model?: string;
    reasoningEffort?: ReasoningEffort;
    restrictions?: AgyTurnRestrictions;
    sink?: TurnSink | null;
  }): Promise<AgyRunTurnResult> {
    await this.ensureStarted();
    const rec = this.ensureSessionRecord(opts.sessionId, opts.cwd);
    if (!rec.loaded) {
      await this.ensureSessionLoaded({ sessionId: opts.sessionId, cwd: opts.cwd });
    }

    const restrictions = opts.restrictions ?? this.restrictionsBySession.get(opts.sessionId);
    if (restrictions) await this.applyTurnRestrictions(opts.sessionId, restrictions);
    if (this.activeTurns.has(opts.sessionId)) throw new Error("Antigravity session is already busy");
    if (opts.images?.length && !this.capabilities?.promptCapabilities?.image) {
      throw new Error("Antigravity did not advertise image input");
    }
    if (opts.model || opts.reasoningEffort) await this.configureSession(rec, opts.model, opts.reasoningEffort);
    if (this.activeTurns.has(opts.sessionId)) throw new Error("Antigravity session is already busy");
    const notices = [rec.handoff, opts.notices].filter(Boolean).join("\n\n");
    const fullText = trimAgyPromptToBudget(notices, opts.input);
    const blocks = promptBlocks(fullText, opts.images);

    if (opts.reminderNotice && !opts.input.trim()) {
      this.pushMessage(rec, {
        role: "user",
        source: opts.reminderNotice.source,
        content: opts.reminderNotice.text,
        metadata: {
          origin: opts.origin || "peer",
          kind: "system-reminder",
          source: opts.reminderNotice.source,
        },
        ...(opts.images?.length ? { images: opts.images } : {}),
      });
    } else {
      this.pushMessage(rec, {
        role: "user",
        content: opts.input,
        ...(opts.origin ? { metadata: { origin: opts.origin } } : {}),
        ...(opts.images?.length ? { images: opts.images } : {}),
      });
    }
    rec.activeAssistant = null;
    const msgStartIdx = rec.messages.length;

    let timedOut = false;
    const turnCtx: ActiveTurnContext = {
      sessionId: opts.sessionId,
      cwd: path.resolve(expandHomePath(opts.cwd)),
      restrictions,
      cancellation: new AbortController(),
      steers: [],
      sink: opts.sink,
      step: 1,
      idleTimer: null,
      onIdleTimeout: () => {
        timedOut = true;
        void this.cancelTurn(opts.sessionId);
      },
    };
    this.activeTurns.set(opts.sessionId, turnCtx);
    this.touchIdleHibernation();
    this.resetTurnIdleTimer(turnCtx);
    opts.sink?.onStepStart?.({
      sessionId: opts.sessionId,
      turn: 1,
      step: 1,
      systemPromptChars: rec.setup?.systemPrompt?.length ?? 0,
      toolsCount: 0,
      tsMs: Date.now(),
    });

    try {
      let initialError: unknown;
      let res = await this.acpRequest("session/prompt", {
        sessionId: opts.sessionId, prompt: blocks,
      }, 0).catch((err) => {
        initialError = err;
        return null;
      }) as PromptResponse | null;
      for (const pending of turnCtx.steers) {
        const update = await pending.catch(() => null);
        if (update) res = update;
      }
      if (!res && initialError) throw initialError;
      rec.handoff = undefined;
      if (res?.usage && typeof res.usage === "object") {
        this.recordUsage(opts.sessionId, turnCtx, res.usage);
      }
      rec.activeAssistant = null;
      const text = rec.messages
        .slice(msgStartIdx)
        .filter((m) => m.role === "assistant" && Array.isArray(m.blocks))
        .flatMap((m) =>
          (m.blocks as Array<Record<string, unknown>>)
            .filter((b) => b?.type === "text" && typeof b.text === "string")
            .map((b) => String(b.text)),
        )
        .join("\n\n")
        .trim();
      const reason = res?.stopReason;
      if (timedOut || reason === "cancelled") return { reason: "cancelled", text };
      if (!reason || reason === "end_turn") return { reason: "completed", text };
      if (reason === "refusal" || reason === "max_tokens" || reason === "max_turn_requests") {
        return { reason, text };
      }
      return { reason: "error", text, error: "Unexpected ACP stop reason: " + reason };
    } catch (err) {
      rec.activeAssistant = null;
      const message = err instanceof Error ? err.message : String(err);
      return { reason: "error", text: "", error: message };
    } finally {
      turnCtx.cancellation.abort();
      if (turnCtx.idleTimer) {
        clearTimeout(turnCtx.idleTimer);
        turnCtx.idleTimer = null;
      }
      if (this.activeTurns.get(opts.sessionId) === turnCtx) {
        this.activeTurns.delete(opts.sessionId);
      }
      this.restrictionsBySession.delete(opts.sessionId);
      this.touchIdleHibernation();
    }
  }
}
