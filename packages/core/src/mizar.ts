import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  MizarClient,
  type DynamicToolSpec,
  type MizarClientOptions,
  type ReasoningEffort,
} from "@mizar/sdk";
import type { Context } from "cordis";

import { Logger, Service } from "./runtime.js";
import { DEFAULT_MEGREZ_IDENTITY, type MegrezStewardConfig } from "./config.js";
import { McpConfigManager } from "./mcp.js";

const logger = new Logger("megrez:mizar");

export interface MizarModelMeta {
  provider: string;
  model: string;
  name?: string;
  contextWindow?: number;
  reasoningEfforts?: ReasoningEffort[];
}

export interface ModelEffortSupport {
  found: boolean;
  supportsReasoning: boolean;
  validLevels: ReasoningEffort[];
}

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

/**
 * Clamps a requested reasoning effort to the closest supported level for a model.
 * Returns `undefined` when the model does not support reasoning levels at all.
 */
export function clampReasoningEffort(
  requested: ReasoningEffort | undefined,
  support: ModelEffortSupport,
): ReasoningEffort | undefined {
  if (!requested) return undefined;
  if (!support.found) return requested;
  if (!support.supportsReasoning || support.validLevels.length === 0) {
    return undefined;
  }
  if (support.validLevels.includes(requested)) return requested;
  const targetRank = EFFORT_RANK[requested] ?? 2;
  let best = support.validLevels[0]!;
  let bestDist = Math.abs((EFFORT_RANK[best] ?? 2) - targetRank);
  for (const lvl of support.validLevels.slice(1)) {
    const dist = Math.abs((EFFORT_RANK[lvl] ?? 2) - targetRank);
    if (dist < bestDist) {
      best = lvl;
      bestDist = dist;
    }
  }
  return best;
}

export interface MizarCodemodeConfig {
  enabled: boolean;
  onlyMode: boolean;
  maxWorkers?: number;
  timeoutMs?: number;
}

export interface MizarServiceConfig extends MizarClientOptions {
  steward?: MegrezStewardConfig;
  defaultProvider?: string;
  defaultModel?: string;
  /** Enforce Mizar codemode-only tool exposure for all bots (default true) */
  codemodeOnly?: boolean;
}

export class MizarService extends Service<MizarServiceConfig> {
  static readonly inject = { optional: ["health"] };

  readonly client: MizarClient;
  readonly mcp: McpConfigManager;
  readonly workspace: string;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly codemodeOnly: boolean;
  codemodeConfig: MizarCodemodeConfig | null = null;

  private starting?: Promise<void>;
  private readonly activatedToolsBySession = new Map<string, Set<string>>();
  private readonly allowedDeferredBySession = new Map<string, Set<string>>();
  private started = false;
  private stopping = false;
  private modelsWatcher: FSWatcher | null = null;
  private modelsReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private lastModelsSig: string | null = null;
  private modelsSyncInFlight: Promise<boolean> | null = null;
  private cachedCatalog: MizarModelMeta[] | null = null;
  private catalogByProviderModel = new Map<string, MizarModelMeta>();
  private catalogByModel = new Map<string, MizarModelMeta>();
  private lastStatCheckAt = 0;

  constructor(ctx: Context, config: MizarServiceConfig) {
    super(ctx, "mizar", false);
    this.config = config;
    this.workspace = config.workspace;
    this.defaultProvider = config.defaultProvider;
    this.defaultModel = config.defaultModel;
    this.codemodeOnly = config.codemodeOnly !== false;

    const { defaultProvider: _dp, defaultModel: _dm, codemodeOnly: _cm, steward: _steward, ...clientOpts } = config;
    const effectiveIdentity =
      clientOpts.identity !== undefined
        ? clientOpts.identity
        : clientOpts.identityFile !== undefined
          ? undefined
          : DEFAULT_MEGREZ_IDENTITY;

    this.client = new MizarClient({
      ...clientOpts,
      ...(effectiveIdentity !== undefined ? { identity: effectiveIdentity } : {}),
    });
    this.mcp = new McpConfigManager(this.client, {
      workspace: config.workspace,
      isolated: config.isolated,
    });
    this.client.setToolInvokeHandler((req) => ctx.agentTools.invoke("mizar", req, async (preview, details) => {
      await this.client.emitToolUpdate({ callId: req.callId, preview, details });
    }));
  }

  protected async start() {
    await this.registerToolDiscoveryTool();
  }

  ensureStarted(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error("Mizar is stopping"));
    if (this.starting) return this.starting;
    if (this.started) return Promise.resolve();
    this.starting = this.startBridge().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async startBridge(): Promise<void> {
    const reporter = this.ctx.health?.claim("mizar", this.ctx);
    try {
      const ready = await this.client.start();
      this.started = true;
      // Swallow asynchronous EPIPE / destroyed-stream errors on the bridge child stdin pipe
      const procStdin = (
        this.client as unknown as {
          proc?: {
            stdin?: NodeJS.WritableStream & {
              on?: (ev: string, fn: (err: NodeJS.ErrnoException) => void) => void;
            };
          };
        }
      ).proc?.stdin;
      procStdin?.on?.("error", (err) => {
        if (
          this.stopping ||
          !this.started ||
          err?.code === "EPIPE" ||
          err?.code === "ERR_STREAM_DESTROYED"
        ) {
          return;
        }
        logger.warn(`Mizar bridge stdin error: ${err.message}`);
      });
      this.startModelsWatcher();
      // Mizar bridge does not inherit settings.json codemode.onlyMode; enforce it explicitly.
      if (this.codemodeOnly && !this.config.mock) {
        const cm = await this.client
          .call<{
            enabled?: boolean;
            onlyMode?: boolean;
            maxWorkers?: number;
            timeoutMs?: number;
          }>("codemode.set_config", { onlyMode: true })
          .catch((err) => {
            logger.warn(
              `Failed to enable Mizar codemode-only mode: ${err instanceof Error ? err.message : String(err)}`,
            );
            return null;
          });
        if (cm) {
          this.codemodeConfig = {
            enabled: cm.enabled !== false,
            onlyMode: cm.onlyMode === true,
            ...(typeof cm.maxWorkers === "number" ? { maxWorkers: cm.maxWorkers } : {}),
            ...(typeof cm.timeoutMs === "number" ? { timeoutMs: cm.timeoutMs } : {}),
          };
        }
      }
      const steward = this.config.steward;
      const ratio = steward?.checkRatio;
      await this.client.setHandoffConfig({
        enabled: true,
        autoHandoff: true,
        softTriggerRatio: ratio && ratio > 0.2 && ratio <= 0.98 ? ratio : 0.8,
        supersedeReads: steward?.supersedeReads !== false,
        dropUseless: steward?.dropUseless !== false,
        pruneWarmSuffixTokens: steward?.pruneWarmSuffixTokens,
        pruneIdleFlushMinutes: steward?.pruneIdleFlushMinutes,
        idleSealMinutes: steward?.idleSealMinutes,
        idleSealMinTokens: steward?.idleSealMinTokens,
      });
      await this.ctx.agentTools.publishPending();
      const { servers } = await this.mcp.buildMergedServers();
      if (Object.keys(servers).length) await this.mcp.reload({ servers, waitReady: false });
      reporter?.ok(
        `protocol=${ready.protocolVersion} model=${ready.activeProvider}/${ready.activeModel ?? "default"}${this.codemodeConfig?.onlyMode ? " codemode=only" : ""}`,
      );
      this.client.onUnexpectedExit((info) => {
        this.started = false;
        reporter?.error(
          `bridge exited unexpectedly (code=${info.code}, signal=${info.signal})`,
        );
      });
    } catch (err) {
      this.started = false;
      await this.ctx.agentTools.unpublishAll();
      this.stopModelsWatcher();
      await this.client.stop().catch(() => undefined);
      reporter?.error(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  get isRunning(): boolean {
    return !this.stopping && this.started && !this.starting;
  }

  protected async stop(): Promise<void> {
    this.stopping = true;
    await this.starting?.catch(() => undefined);
    if (!this.started) return;
    this.started = false;
    this.stopModelsWatcher();
    await this.client.stop().catch(() => undefined);
  }

  private getGlobalModelsPath(): string {
    return path.join(os.homedir(), ".mizar", "models.json");
  }

  private readModelsFileSig(filePath: string): string | null {
    try {
      if (!existsSync(filePath)) return null;
      const st = statSync(filePath);
      return `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch {
      return null;
    }
  }

  private startModelsWatcher(): void {
    if (this.config.isolated || this.config.mock) return;
    const modelsPath = this.getGlobalModelsPath();
    const mizarDir = path.dirname(modelsPath);
    this.lastModelsSig = this.readModelsFileSig(modelsPath);
    if (!existsSync(mizarDir)) return;
    try {
      // Watch parent directory so atomic write-tmp+rename updates by Magpie/Mizar never break the watcher
      this.modelsWatcher = watch(mizarDir, (_eventType, filename) => {
        if (filename && String(filename) !== "models.json") return;
        if (this.modelsReloadTimer) clearTimeout(this.modelsReloadTimer);
        this.modelsReloadTimer = setTimeout(() => {
          this.modelsReloadTimer = null;
          void this.syncModelsIfChanged().catch(() => undefined);
        }, 400);
        this.modelsReloadTimer.unref?.();
      });
      this.modelsWatcher.on("error", () => {
        // Non-fatal: on-demand syncModelsIfChanged() still catches updates
      });
      this.modelsWatcher.unref?.();
    } catch {
      this.modelsWatcher = null;
    }
  }

  private stopModelsWatcher(): void {
    if (this.modelsReloadTimer) {
      clearTimeout(this.modelsReloadTimer);
      this.modelsReloadTimer = null;
    }
    if (this.modelsWatcher) {
      try {
        this.modelsWatcher.close();
      } catch {
        // ignore
      }
      this.modelsWatcher = null;
    }
  }

  /**
   * Hot-reloads Mizar's model router when `~/.mizar/models.json` changes on disk
   * (e.g., updated by Magpie or `mizar`), keeping Megrez in sync without restarting the gateway.
   */
  async syncModelsIfChanged(force = false): Promise<boolean> {
    if (!this.isRunning || this.config.isolated || this.config.mock) return false;
    if (this.modelsSyncInFlight) return this.modelsSyncInFlight;

    const modelsPath = this.getGlobalModelsPath();
    const sig = this.readModelsFileSig(modelsPath);
    if (!sig) return false;
    if (!force && sig === this.lastModelsSig) return false;

    const run = (async () => {
      try {
        const raw = await readFile(modelsPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        const res = await this.client.reloadRouter(parsed);
        this.lastModelsSig = sig;
        this.cachedCatalog = null;
        const summary = (res.providers ?? [])
          .map((p) => `${p.id}:${p.models?.length ?? 0}`)
          .join(", ");
        logger.info(`Hot-reloaded Mizar models from ~/.mizar/models.json (${summary || "0"})`);
        return true;
      } catch (err) {
        logger.warn(
          `Failed hot-reloading ~/.mizar/models.json: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      } finally {
        this.modelsSyncInFlight = null;
      }
    })();

    this.modelsSyncInFlight = run;
    return run;
  }

  registerTool(tool: DynamicToolSpec) {
    if (!this.started || this.stopping) return;
    return this.publishTool(tool);
  }

  private async publishTool(tool: DynamicToolSpec): Promise<() => Promise<void>> {
    const exposure =
      this.codemodeOnly && (!tool.exposure || tool.exposure === "direct")
        ? "codemode"
        : tool.exposure;
    await this.client.registerTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      exposure,
      executionMode: tool.executionMode,
      annotations: tool.annotations,
      namespace: tool.namespace,
      defaultActive: tool.defaultActive,
      promptSnippet: tool.promptSnippet,
      promptGuidelines: tool.promptGuidelines,
      timeoutMs: tool.timeoutMs,
    });
    return async () => {
      if (this.isRunning) await this.client.unregisterTool(tool.name).catch(() => undefined);
    };
  }



  /**
   * Returns normalized model metadata from Mizar (supporting both camelCase runtime fields
   * `contextWindow`/`reasoningEfforts` and snake_case SDK types).
   */
  async listModelCatalog(opts?: { refresh?: boolean }): Promise<MizarModelMeta[]> {
    await this.ensureStarted();
    // When OS fs.watch is active, avoid calling statSync on every single turn (throttle to 3s)
    const now = Date.now();
    const shouldCheckDisk =
      Boolean(opts?.refresh) || !this.modelsWatcher || now - this.lastStatCheckAt >= 3_000;
    let reloaded = false;
    if (shouldCheckDisk) {
      this.lastStatCheckAt = now;
      reloaded = await this.syncModelsIfChanged().catch(() => false);
    }
    if (!reloaded && !opts?.refresh && this.cachedCatalog) {
      return this.cachedCatalog;
    }
    const info = await this.client.info().catch(() => null);
    if (!info) return this.cachedCatalog ?? [];
    const catalog: MizarModelMeta[] = [];
    const byPM = new Map<string, MizarModelMeta>();
    const byM = new Map<string, MizarModelMeta>();
    for (const p of info.providers ?? []) {
      for (const raw of p.models ?? []) {
        const m = raw as unknown as {
          id: string;
          name?: string;
          contextWindow?: number;
          context_window?: number;
          reasoningEfforts?: string[] | null;
          reasoning_efforts?: string[] | null;
        };
        const ctxWin = m.contextWindow ?? m.context_window;
        const rawEfforts = m.reasoningEfforts ?? m.reasoning_efforts;
        const efforts = Array.isArray(rawEfforts)
          ? (rawEfforts.filter(
              (e): e is ReasoningEffort =>
                typeof e === "string" && e in EFFORT_RANK,
            ) as ReasoningEffort[])
          : undefined;
        const meta: MizarModelMeta = {
          provider: p.id,
          model: m.id,
          ...(m.name && m.name !== m.id ? { name: m.name } : {}),
          ...(typeof ctxWin === "number" && ctxWin > 0
            ? { contextWindow: ctxWin }
            : {}),
          ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
        };
        catalog.push(meta);
        byPM.set(`${p.id.toLowerCase()}\0${m.id.toLowerCase()}`, meta);
        if (!byM.has(m.id.toLowerCase())) {
          byM.set(m.id.toLowerCase(), meta);
        }
      }
    }
    this.cachedCatalog = catalog;
    this.catalogByProviderModel = byPM;
    this.catalogByModel = byM;
    return catalog;
  }

  /**
   * Resolves the exact reasoning effort levels supported by a given provider/model
   * according to Mizar's live model catalog (O(1) Map lookup on warm cache).
   */
  async resolveModelEfforts(
    provider?: string,
    model?: string,
  ): Promise<ModelEffortSupport> {
    if (!model) {
      return { found: false, supportsReasoning: true, validLevels: [] };
    }
    await this.listModelCatalog();
    const pLower = provider?.toLowerCase();
    const mLower = model.toLowerCase();
    const hit =
      (pLower ? this.catalogByProviderModel.get(`${pLower}\0${mLower}`) : undefined) ??
      this.catalogByModel.get(mLower);
    if (!hit) {
      return { found: false, supportsReasoning: true, validLevels: [] };
    }
    const levels = hit.reasoningEfforts ?? [];
    return {
      found: true,
      supportsReasoning: levels.length > 0,
      validLevels: levels,
    };
  }

  getActivatedTools(sessionId: string): Set<string> {
    return this.activatedToolsBySession.get(sessionId) ?? new Set<string>();
  }

  setAllowedDeferredTools(sessionId: string, names: Set<string>): void {
    this.allowedDeferredBySession.set(sessionId, names);
  }

  clearSessionToolState(sessionId: string): void {
    this.activatedToolsBySession.delete(sessionId);
    this.allowedDeferredBySession.delete(sessionId);
  }

  private async registerToolDiscoveryTool(): Promise<void> {
    await this.ctx.agentTools.registerTool<{ query: string }>(
      {
        name: "find_tools",
        capability: "general",
        description:
          "Search and activate on-demand tools (team collaboration, QQ group/history/admin/files, cron schedules, archived chat history read_own_chat, memory edits). Pass keywords or 'list' to browse.",
        exposure: this.codemodeOnly ? "codemode" : "direct",
        defaultActive: true,
        annotations: { readOnlyHint: true, idempotentHint: true },
        promptSnippet: "Discover and activate deferred tools (QQ, team, cron, chat archive, memory).",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Keywords or category (e.g. 'qq history', 'delegate', 'cron', 'read_own_chat', 'forget', or 'list').",
            },
          },
          required: ["query"],
        },
        execute: async (args, tctx) => {
          const sid = tctx.sessionId;
          const rawQuery = String(args.query ?? "").trim().toLowerCase();
          if (!rawQuery) {
            return { text: "Please provide a query or 'list'.", isError: true };
          }
          const allowed = sid ? this.allowedDeferredBySession.get(sid) : undefined;
          const candidates = this.ctx.agentTools.definitions()
            .filter((d) => d.defaultActive === false)
            .filter((d) => !allowed || allowed.has(d.name));

          if (candidates.length === 0) {
            return { text: "No on-demand tools available in this session." };
          }

          if (rawQuery === "list" || rawQuery === "all" || rawQuery === "*") {
            const lines = candidates.map((d) => {
              const snippet = d.promptSnippet ?? d.description.slice(0, 90);
              return `- ${d.name} [${d.capability ?? "general"}]: ${snippet}`;
            });
            return { text: `Available on-demand tools (${candidates.length}):\n${lines.join("\n")}` };
          }

          const tokens = rawQuery.split(/[\s,;/]+/).filter(Boolean);
          const scored = candidates
            .map((d) => {
              const nameL = d.name.toLowerCase();
              const hay = `${nameL} ${(d.capability ?? "general").toLowerCase()} ${(d.promptSnippet ?? "").toLowerCase()} ${d.description.toLowerCase()}`;
              let score = 0;
              for (const tok of tokens) {
                if (nameL === tok) score += 20;
                else if (nameL.includes(tok)) score += 10;
                if (hay.includes(tok)) score += 3;
              }
              return { def: d, score };
            })
            .filter((s) => s.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 6);

          if (scored.length === 0) {
            return {
              text: `No on-demand tools matched "${args.query}". Available: ${candidates.map((c) => c.name).join(", ")}`,
            };
          }

          const matchedNames = scored.map((s) => s.def.name);
          if (sid) {
            const active = this.activatedToolsBySession.get(sid) ?? new Set<string>();
            for (const name of matchedNames) active.add(name);
            this.activatedToolsBySession.set(sid, active);
            await this.client
              .setSessionToolPolicy({ sessionId: sid, enable: matchedNames })
              .catch(() => undefined);
          }

          const summary = scored.map(
            (s) => `- ${s.def.name}: ${s.def.promptSnippet ?? s.def.description.slice(0, 120)}`,
          );
          return {
            text: `Activated ${matchedNames.length} tool(s) for this session — you can call them on your next step:\n${summary.join("\n")}`,
          };
        },
      },
      this.ctx,
    );
  }


}
