import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
  McpReloadParams,
  McpServerConfig,
  McpServerStatus,
  MizarClient,
} from "@mizar/sdk";

interface McpJsonFile {
  autoEnableCodemode?: boolean;
  mcpServers?: Record<string, McpServerConfig>;
}

export interface McpConfigManagerOptions {
  workspace: string;
  isolated?: boolean;
}

/**
 * Aggregates workspace/plugin/programmatic MCP server definitions and
 * hot-reloads Mizar's `McpManager` fiber through `mizar bridge`.
 */
export class McpConfigManager {
  private readonly bridge: MizarClient;
  private readonly opts: McpConfigManagerOptions;
  private readonly programmaticServers = new Map<string, McpServerConfig>();
  private readonly pluginServers = new Map<string, Record<string, McpServerConfig>>();

  constructor(bridge: MizarClient, opts: McpConfigManagerOptions) {
    this.bridge = bridge;
    this.opts = opts;
  }

  setServer(name: string, config: McpServerConfig): void {
    this.programmaticServers.set(name, config);
  }

  removeServer(name: string): boolean {
    return this.programmaticServers.delete(name);
  }

  clearProgrammaticServers(): void {
    this.programmaticServers.clear();
  }

  setPluginServers(
    pluginId: string,
    servers: Record<string, McpServerConfig>,
  ): void {
    this.pluginServers.set(pluginId, servers);
  }

  removePluginServers(pluginId: string): boolean {
    return this.pluginServers.delete(pluginId);
  }

  async readConfigFile(filePath: string): Promise<McpJsonFile | null> {
    if (!existsSync(filePath)) return null;
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as McpJsonFile;
  }

  async buildMergedServers(): Promise<{
    servers: Record<string, McpServerConfig>;
    autoEnableCodemode: boolean;
  }> {
    const merged: Record<string, McpServerConfig> = {};
    const sources = new Map<string, string>();
    let autoEnableCodemode = true;
    const addSource = (
      source: string,
      servers: Record<string, McpServerConfig> | undefined,
    ) => {
      if (!servers) return;
      for (const [name, config] of Object.entries(servers)) {
        const existing = sources.get(name);
        if (existing && existing !== source) {
          throw new Error(
            `MCP server "${name}" is defined by conflicting sources: ${existing} and ${source}`,
          );
        }
        sources.set(name, source);
        merged[name] = config;
      }
    };

    const file = path.join(this.opts.workspace, ".mizar/mcp.json");
    const parsed = await this.readConfigFile(file);
    if (parsed) {
      if (parsed.autoEnableCodemode !== undefined) {
        autoEnableCodemode = parsed.autoEnableCodemode;
      }
      addSource(file, parsed.mcpServers);
    }

    for (const [pluginId, servers] of this.pluginServers.entries()) {
      addSource(`plugin:${pluginId}`, servers);
    }
    const programmatic: Record<string, McpServerConfig> = {};
    for (const [name, cfg] of this.programmaticServers.entries()) {
      programmatic[name] = cfg;
    }
    addSource("programmatic", programmatic);

    return { servers: merged, autoEnableCodemode };
  }

  async reload(
    overrides?: Partial<McpReloadParams>,
  ): Promise<McpServerStatus[]> {
    const { servers, autoEnableCodemode } = await this.buildMergedServers();
    const res = await this.bridge.reloadMcp({
      servers: overrides?.servers ?? servers,
      loadConfigFiles: overrides?.loadConfigFiles ?? false,
      skipGlobalConfig: overrides?.skipGlobalConfig ?? Boolean(this.opts.isolated),
      autoEnableCodemode: overrides?.autoEnableCodemode ?? autoEnableCodemode,
      waitReady: overrides?.waitReady ?? true,
    });
    return res.statuses;
  }

  async status(): Promise<McpServerStatus[]> {
    const res = await this.bridge.mcpStatus();
    return res.statuses;
  }
}
