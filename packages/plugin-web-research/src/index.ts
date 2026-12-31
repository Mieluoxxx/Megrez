import { Logger, Schema, Service } from "@megrez/core";
import type { McpServerConfig } from "@mizar/sdk";
import type { Context, Plugin, Schema as SchemaType } from "cordis";

import { registerGitHubTool } from "./github.js";
import { registerWebFetchTool } from "./web-fetch.js";

const logger = new Logger("web-research");

export interface WebResearchPluginConfig {
  /** Optional read-only GitHub PAT (raises API limit from 60 to 5000 req/hr) */
  githubToken?: string;
  /** Fall back to logged-in `gh auth token` when no explicit githubToken/env is set (default true) */
  useGhCliToken?: boolean;
  /** Allow github_inspect to read private repos accessible to the token (default false for group safety) */
  allowPrivateRepos?: boolean;
  /** Enable read-only `github_inspect` tool (default true) */
  enableGitHub?: boolean;
  /** Enable SSRF-safe `web_fetch` tool (default true) */
  enableWebFetch?: boolean;
  /** Connect free Exa MCP (`https://mcp.exa.ai/mcp`) in direct exposure mode (default true) */
  enableExaMcp?: boolean;
  /** Custom Exa MCP URL (default `https://mcp.exa.ai/mcp`) */
  exaMcpUrl?: string;
  /** Connect free DeepWiki MCP (`https://mcp.deepwiki.com/mcp`) in direct exposure mode (default true) */
  enableDeepWikiMcp?: boolean;
  /** Custom DeepWiki MCP URL (default `https://mcp.deepwiki.com/mcp`) */
  deepWikiMcpUrl?: string;
  /** Cache TTL in minutes for GitHub/Web read results (default 20) */
  cacheTtlMinutes?: number;
  /** HTTP timeout in ms (default 12000) */
  timeoutMs?: number;
}

function buildResearchPromptSection(opts: {
  github: boolean;
  webFetch: boolean;
  exa: boolean;
  deepWiki: boolean;
}): string {
  const lines = [
    "<web_research_capabilities>",
    "You have safe, read-only external research tools available in both DMs and group chats (for all users):",
  ];
  if (opts.github) {
    lines.push(
      "- `github_inspect`: directly inspect public GitHub repos (`repo`, `readme`, `tree`, `file`) and search repos/code/issues (`search_repos`, `search_code`, `search_issues`). Always verify real repo facts/code via tools instead of guessing.",
    );
  }
  if (opts.deepWiki) {
    lines.push(
      "- DeepWiki MCP (`mcp__deepwiki__ask_wiki_question` / `mcp__deepwiki__read_wiki_structure` / `mcp__deepwiki__read_wiki_contents`): great for architecture-level questions on indexed GitHub repos; fall back to `github_inspect` (`readme`/`tree`/`file`) for new or unindexed repos.",
    );
  }
  if (opts.exa) {
    lines.push(
      "- Exa MCP (`mcp__exa__web_search_exa` / `mcp__exa__web_fetch_exa`): free web search & page fetching when no direct URL is given.",
    );
  }
  if (opts.webFetch) {
    lines.push(
      "- `web_fetch`: read public docs, blog posts, or technical web pages (SSRF-protected).",
    );
  }
  lines.push(
    "- Fast vs. slow division of labor:",
    "  - Handle single GitHub repo lookups, repo searches, README/file reads, and web/doc checks yourself in seconds.",
    "  - Only delegate to `浮浮酱` (Owner-only) when deep multi-repo audits, local cloning/execution, or code/config modifications are needed.",
    "- Presentation in QQ groups: when a GitHub repo summary or search list exceeds ~400 chars, prefer calling `qq_interact(action=\"send_forward\")` with clean structured nodes (e.g. 1. 结论概览 / 2. 核心机制或项目清单 / 3. 风险与链接) instead of dumping a wall of text.",
    "</web_research_capabilities>",
  );
  return lines.join("\n");
}

export class WebResearchService extends Service<WebResearchPluginConfig> {
  static readonly inject = {
    optional: ["health", "mizar"],
  };

  constructor(ctx: Context, config: WebResearchPluginConfig = {}) {
    super(ctx, "web-research", true);
    this.config = config;
  }

  protected async start(): Promise<void> {
    const reporter = this.ctx.get("health")?.claim("web-research", this.ctx);
    const enableGitHub = this.config.enableGitHub !== false;
    const enableWebFetch = this.config.enableWebFetch !== false;
    const enableExaMcp = this.config.enableExaMcp !== false;
    const enableDeepWikiMcp = this.config.enableDeepWikiMcp !== false;
    const cacheTtlMs = Math.max(1, this.config.cacheTtlMinutes ?? 20) * 60 * 1000;
    const timeoutMs = Math.max(3_000, this.config.timeoutMs ?? 12_000);

    const mizar = this.ctx.mizar;
    const registered: string[] = [];
    let ghAuthNote = "";
    if (enableGitHub) {
      const { authSource } = await registerGitHubTool(this.ctx, {
        token: this.config.githubToken,
        useGhCliToken: this.config.useGhCliToken !== false,
        allowPrivateRepos: Boolean(this.config.allowPrivateRepos),
        cacheTtlMs,
        timeoutMs,
      });
      registered.push("github_inspect");
      ghAuthNote = ` ghAuth=${authSource}`;
    }
    if (enableWebFetch) {
      await registerWebFetchTool(this.ctx, {
        cacheTtlMs: Math.min(cacheTtlMs, 15 * 60 * 1000),
        timeoutMs,
      });
      registered.push("web_fetch");
    }

    this.ctx.agentPrompts.add(
      {
        id: "megrez-web-research",
        order: 24,
        content: buildResearchPromptSection({
          github: enableGitHub,
          webFetch: enableWebFetch,
          exa: enableExaMcp,
          deepWiki: enableDeepWikiMcp,
        }),
      },
      this.ctx,
    );

    const mcpServers: Record<string, McpServerConfig> = {};
    if (enableExaMcp) {
      mcpServers.exa = {
        url: this.config.exaMcpUrl?.trim() || "https://mcp.exa.ai/mcp",
        exposure: "direct",
        description: "Free Exa web & code search MCP",
        timeoutMs: 15_000,
      };
    }
    if (enableDeepWikiMcp) {
      mcpServers.deepwiki = {
        url:
          this.config.deepWikiMcpUrl?.trim() ||
          "https://mcp.deepwiki.com/mcp",
        exposure: "direct",
        description: "Free DeepWiki GitHub repository documentation MCP",
        timeoutMs: 15_000,
      };
    }

    let mcpSummary = "mcp=none";
    if (mizar && Object.keys(mcpServers).length > 0) {
      mizar.mcp.setPluginServers("web-research", mcpServers);
      this.ctx.effect(() => () => {
        mizar.mcp.removePluginServers("web-research");
        if (mizar.isRunning) {
          void mizar.mcp.reload({ waitReady: false }).catch(() => undefined);
        }
      });
      if (mizar.isRunning) {
        try {
          const statuses = await mizar.mcp.reload({ waitReady: true });
          mcpSummary = statuses
            .map(
              (s) =>
                `${s.name}:${s.state}(${s.toolsCount ?? 0}t)`,
            )
            .join(",");
          logger.info(
            `Connected research MCP servers: ${statuses
              .map(
                (s) =>
                  `${s.name}=${s.state}[${s.registeredTools.map((t) => t.name).join(",") || s.error || "0"}]`,
              )
              .join(" | ")}`,
          );
        } catch (err) {
          mcpSummary = "mcp=reload-failed";
          logger.warn(
            `Failed reloading research MCP servers: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const detail = `tools=[${registered.join(",")}]${ghAuthNote} ${mcpSummary}`;
    reporter?.ok(detail);
    logger.info(`WebResearch ready (${detail})`);
  }
}

export const name = "web-research";

export const Config: SchemaType<WebResearchPluginConfig> = Schema.object({
  githubToken: Schema.string().description(
    "Optional read-only GitHub PAT (raises rate limit from 60 to 5000 req/hr)",
  ),
  useGhCliToken: Schema.boolean().default(true),
  allowPrivateRepos: Schema.boolean().default(false),
  enableGitHub: Schema.boolean().default(true),
  enableWebFetch: Schema.boolean().default(true),
  enableExaMcp: Schema.boolean().default(true),
  exaMcpUrl: Schema.string().default("https://mcp.exa.ai/mcp"),
  enableDeepWikiMcp: Schema.boolean().default(true),
  deepWikiMcpUrl: Schema.string().default("https://mcp.deepwiki.com/mcp"),
  cacheTtlMinutes: Schema.number().default(20),
  timeoutMs: Schema.number().default(12_000),
}) as SchemaType<WebResearchPluginConfig>;

export function apply(ctx: Context, config: WebResearchPluginConfig = {}): void {
  ctx.plugin(WebResearchService as unknown as Plugin.Object<Context, any>, config);
}

export * from "./cache.js";
export * from "./github.js";
export * from "./web-fetch.js";
