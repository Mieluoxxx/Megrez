import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type { Context } from "cordis";

import { parseBotAddress } from "./federation.js";
import { Logger, Service } from "./runtime.js";
import type { ToolExecutionContext } from "./agent/tool-registry.js";
import type { LifelineSessionHook } from "./session-hooks.js";

const logger = new Logger("megrez:tasks-bridge");

export interface TasksBridgeConfig {
  /** Override path to NSHerdr control socket (defaults to `~/.config/nsherdr/nsherdr.sock`). */
  socketPath?: string;
}

export function resolveNsherdrSocketPath(override?: string): string {
  if (override?.trim()) return override.trim();
  const envHome = process.env.NSHERDR_HOME?.trim();
  if (envHome) return path.join(envHome, "nsherdr.sock");
  return path.join(os.homedir(), ".config", "nsherdr", "nsherdr.sock");
}

export async function callNsherdrTasks(
  payload: Record<string, unknown>,
  opts: { socketPath?: string; timeoutMs?: number } = {},
): Promise<unknown> {
  const sockPath = resolveNsherdrSocketPath(opts.socketPath);
  if (!existsSync(sockPath)) {
    throw new Error(`NSHerdr control socket not found at ${sockPath}`);
  }
  const timeoutMs = opts.timeoutMs ?? 12_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = "";
    const done = (err: Error | null, val?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val);
    };

    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      done(new Error(`NSHerdr tasks RPC timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    socket.on("error", (err) => {
      done(new Error(`NSHerdr socket error: ${err.message}`));
    });
    socket.on("connect", () => {
      try {
        socket.write(`${JSON.stringify({ op: "tasks", payload })}\n`);
      } catch (err) {
        done(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        const res = JSON.parse(line) as { ok?: boolean; result?: unknown; error?: string };
        if (res.ok) done(null, res.result);
        else done(new Error(res.error || "NSHerdr tasks request failed"));
      } catch (err) {
        done(
          new Error(
            `Invalid NSHerdr control response: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
    socket.on("end", () => {
      if (!settled) {
        const line = buf.trim();
        if (line) {
          try {
            const res = JSON.parse(line) as { ok?: boolean; result?: unknown; error?: string };
            if (res.ok) return done(null, res.result);
            return done(new Error(res.error || "NSHerdr tasks request failed"));
          } catch {
            // fall through
          }
        }
        done(new Error("NSHerdr control socket closed before responding"));
      }
    });
  });
}

const botUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const workspaceRule =
  'Choose `workspaceMode` explicitly: "worktree" for development, "local" for read-only research, operations, and all other tasks.';
const statusRule =
  'Tasks are created in "todo" without starting a run by default (`start: false`). Pass `start: true` only when requesting immediate execution.';
const createRule = `Set \`executor\` to the Bot UUID. ${workspaceRule} ${statusRule}`;

interface BoardTaskBrief {
  number?: number;
  title?: string;
  status?: string;
  executor?: { id?: string; uuid?: string; label?: string };
  workspace?: { adapter?: string; branch?: string };
}

function renderChiefPolicySection(tasks: BoardTaskBrief[]): string {
  const active = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
  const inReview = active.filter((t) => t.status === "in_review");
  const blocked = active.filter((t) => t.status === "blocked");

  const lines: string[] = [
    `<nsherdr_tasks_policy role="chief" active="${active.length}" in_review="${inReview.length}" blocked="${blocked.length}">`,
    "You have direct first-class access to the NSHerdr Tasks Board via `task_list`, `task_get`, `task_create`, `task_update`, `task_delete`, `task_comment`, `task_issue`, and `task_dep`.",
    "## Task Board Guidance",
    "- Use `task_create` for tracked engineering or repository work with `title`, self-contained `description` including goal and acceptance criteria, and `projectPath`. Use task_list({projectsOnly:true}) for projectId. Keep project and priority out of titles. Priority is display-only.",
    "- Ordinary conversation stays in chat unless the user asks to track the work on the board.",
    "- Choose the specialist Bot UUID from `list_bots` or `federation_list_bots`. If no specialist owns the project, omit `executor` to use the primary local Bot.",
    createRule,
    "- Use `task_comment` for feedback or progress updates, `task_issue` to file/list/resolve bot-attributed issues, and `task_update` to update board state.",
  ];

  if (active.length > 0) {
    lines.push("## Current Open Board Tasks");
    for (const t of active.slice(0, 8)) {
      const br = t.workspace?.branch ? ` · ${t.workspace.branch}` : "";
      lines.push(
        `- #${t.number ?? "?"} [${t.status ?? "todo"}] ${t.title ?? ""} (executor=${t.executor?.uuid ?? t.executor?.id ?? "?"}${br})`,
      );
    }
  }
  lines.push("</nsherdr_tasks_policy>");
  return lines.join("\n");
}

function renderTaskRunPolicySection(): string {
  return [
    `<nsherdr_task_run_policy>`,
    "You are executing inside an isolated NSHerdr Task session.",
    "- Work inside the workspace specified in the task briefing; do not merge/publish into main unless explicitly requested.",
    "- Decompose complex work with `task_create({ parent: \"#<N>\", ... })` when helpful, and post progress updates with `task_comment`.",
    "- Report review findings or concrete defects with `task_issue` (attributed to your Bot identity) and resolve them when addressed.",
    createRule,
    "- When the task is ready for review or blocked, call `task_finish({ task: \"#<N>\", status: \"in_review\" | \"blocked\", summary: \"What changed & how verified\" })` to record the verdict on the board.",
    `</nsherdr_task_run_policy>`,
  ].join("\n");
}

/**
 * Product-level NSHerdr Tasks Bridge (`ctx.tasksBridge`):
 * - Registers first-class `task_*` Bot tools talking directly to `~/.config/nsherdr/nsherdr.sock`
 * - Registers a composable `LifelineSessionHook` (inspired by Eta's SessionHooks) to inject
 *   role-scoped task policies & gate `task_finish` cleanly across Chief vs Task sessions.
 */
export class TasksBridgeService extends Service<TasksBridgeConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["team", "federation"],
  };

  private readonly socketPath: string;
  private readonly hostId: string;

  constructor(ctx: Context, config: TasksBridgeConfig = {}) {
    super(ctx, "tasksBridge", false);
    this.socketPath = resolveNsherdrSocketPath(config.socketPath);
    this.hostId = (
      process.env.MEGREZ_HOST_ID ??
      os.hostname().split(".")[0] ??
      "local"
    )
      .trim()
      .toLowerCase();
  }

  protected async start(): Promise<void> {
    this.registerSessionHooks();
    await this.registerTools().catch((err) => {
      logger.warn(
        `Failed to register nsherdr task tools: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private getHostId(): string {
    return (this.ctx.federation?.hostId || this.hostId).trim().toLowerCase();
  }

  private resolveCallerActor(
    tctx?: Partial<ToolExecutionContext>,
  ): { kind: "agent"; id: string; name: string } | undefined {
    const rawBotId = String(tctx?.botId ?? "").trim();
    if (!rawBotId) return undefined;

    const localHost = this.getHostId();
    const parsed = parseBotAddress(rawBotId, localHost);
    const localMatch =
      this.ctx.team?.getBot(parsed.botId) ??
      this.ctx.team?.findBotByRef(rawBotId);
    if (localMatch) {
      const botId = localMatch.id.trim().toLowerCase();
      return {
        kind: "agent",
        id: `${botId}@${localHost}`,
        name: localMatch.name?.trim() || localMatch.id,
      };
    }

    return {
      kind: "agent",
      id: parsed.canonical,
      name: parsed.botId || parsed.canonical,
    };
  }

  private async resolveExecutor(raw?: string): Promise<{
    kind: "megrez";
    id: string;
    uuid?: string;
    label: string;
    hostId: string;
  }> {
    const localHost = this.getHostId();
    const defaultBotId = (this.ctx.team?.getPrimaryMainBotId() ?? "chief").trim().toLowerCase();
    const input = String(raw ?? "").trim();
    const byUuid = botUuid.test(input);
    const hasExplicitHost = input.replace(/^@+/, "").includes("@");
    const parsed = parseBotAddress(input || `${defaultBotId}@${localHost}`, localHost);

    if (!hasExplicitHost || parsed.hostId === localHost) {
      const localMatch = byUuid
        ? this.ctx.team?.getBotByUuid(input)
        : this.ctx.team?.getBot(parsed.botId) ??
          this.ctx.team?.findBotByRef(parsed.botId) ??
          (input ? this.ctx.team?.findBotByRef(input) : undefined);
      if (localMatch) {
        const botId = localMatch.id.trim().toLowerCase();
        return {
          kind: "megrez",
          id: `${botId}@${localHost}`,
          ...(localMatch.uuid ? { uuid: localMatch.uuid } : {}),
          label: localMatch.name?.trim() || localMatch.id,
          hostId: localHost,
        };
      }
    }

    if (input && typeof this.ctx.federation?.discoverPeers === "function") {
      try {
        const peers = await this.ctx.federation.discoverPeers();
        for (const peer of peers) {
          const peerHost = String(peer.hostId || "").trim().toLowerCase();
          if (hasExplicitHost && peerHost !== parsed.hostId) continue;
          for (const bot of peer.bots ?? []) {
            const bId = String(bot.id || "").trim().toLowerCase();
            const bUuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
            const bAddr = parseBotAddress(bot.address || `${bId}@${peerHost}`, peerHost).canonical;
            const bName = String(bot.name || "").trim();
            const matched = byUuid
              ? bUuid.toLowerCase() === input.toLowerCase()
              : bAddr === parsed.canonical ||
                bId === parsed.botId ||
                (!hasExplicitHost && bName.toLowerCase() === input.toLowerCase());
            if (matched) {
              return {
                kind: "megrez",
                id: `${bId}@${peerHost}`,
                ...(bUuid ? { uuid: bUuid } : {}),
                label: bName || bot.id,
                hostId: peerHost,
              };
            }
          }
        }
      } catch {
        // Fleet discovery unavailable.
      }
    }

    if (input) {
      throw new Error(`Bot "${input}" not found on host "${localHost}" or trusted peers.`);
    }

    return {
      kind: "megrez",
      id: parsed.canonical,
      label: parsed.botId || parsed.canonical,
      hostId: parsed.hostId || localHost,
    };
  }

  private registerSessionHooks(): void {
    const hook: LifelineSessionHook = {
      id: "nsherdr-tasks:session-hook",
      beforeTurn: async (ctx) => {
        if (!existsSync(this.socketPath)) {
          return { extraDisabledTools: ["task_finish"] };
        }

        const isTaskSession = ctx.lifelineKey.startsWith(`task:${ctx.bot.id}:`);

        if (isTaskSession) {
          return {
            extraEnabledTools: [
              "task_list",
              "task_get",
              "task_create",
              "task_update",
              "task_delete",
              "task_comment",
              "task_issue",
              "task_finish",
              "task_dep",
            ],
            promptSections: [
              {
                id: "nsherdr-tasks:run-policy",
                order: 42,
                content: renderTaskRunPolicySection(),
              },
            ],
          };
        }

        if (ctx.isMainBot) {
          let tasks: BoardTaskBrief[] = [];
          try {
            const res = (await callNsherdrTasks(
              { op: "list", includeArchived: false },
              { socketPath: this.socketPath, timeoutMs: 800 },
            )) as { tasks?: BoardTaskBrief[] } | null;
            if (Array.isArray(res?.tasks)) tasks = res.tasks;
          } catch {
            // Board socket busy or temporarily restarting; still inject Chief policy.
          }
          return {
            extraDisabledTools: ["task_finish"],
            extraEnabledTools: [
              "task_list",
              "task_get",
              "task_create",
              "task_update",
              "task_delete",
              "task_comment",
              "task_issue",
              "task_dep",
            ],
            promptSections: [
              {
                id: "nsherdr-tasks:chief-policy",
                order: 42,
                content: renderChiefPolicySection(tasks),
              },
            ],
          };
        }

        return {
          extraDisabledTools: ["task_finish"],
          promptSections: [
            {
              id: "nsherdr-tasks:available",
              order: 42,
              content:
                "<nsherdr_tasks_available>NSHerdr Tasks Board tools (`task_list`, `task_get`, `task_create`, `task_comment`, `task_issue`, `task_update`, `task_delete`, `task_dep`) are available for tracking multi-step engineering work.</nsherdr_tasks_available>",
            },
          ],
        };
      },
    };
    this.ctx.lifeline.registerSessionHook(this.ctx, hook);
  }

  private async registerTools(): Promise<void> {
    const tools = this.ctx.agentTools;

    const call = (payload: Record<string, unknown>) =>
      callNsherdrTasks(payload, { socketPath: this.socketPath });

    await tools.registerTool<{ archived?: boolean; projectId?: string; projectsOnly?: boolean }>(
      {
        name: "task_list",
        capability: "team-collab",
        annotations: { readOnlyHint: true, idempotentHint: true },
        description: "List unarchived tasks, filter by project ID or request only the project directory.",
        parameters: {
          type: "object",
          properties: {
            projectsOnly: { type: "boolean", description: "List project IDs, names, repository roots and archive dates instead of tasks." },
            projectId: { type: "string", description: "Filter by project ID" },
            archived: { type: "boolean", description: "Include archived tasks" },
          },
        },
        execute: async (args) => {
          try {
            const res = await call(args?.projectsOnly ? { op: "projectList" } : {
              op: "list",
              includeArchived: Boolean(args?.archived),
              projectId: args?.projectId,
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{ task: string }>(
      {
        name: "task_get",
        capability: "team-collab",
        annotations: { readOnlyHint: true, idempotentHint: true },
        description:
          "Get full details of a task on the NSHerdr Tasks Board by `#number` or task id (including workspace/LayerFS info, runs, dependencies, subtasks, activities).",
        parameters: {
          type: "object",
          required: ["task"],
          properties: {
            task: { type: "string", description: "Task reference such as `#1` or task id" },
          },
        },
        execute: async (args) => {
          try {
            const res = await call({ op: "get", taskId: String(args.task ?? "").trim() });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      title: string;
      description?: string;
      executor?: string;
      projectId?: string | null;
      priority?: "high" | "medium" | "low";
      projectPath?: string;
      workspaceMode: "worktree" | "local";
      status?: "todo";
      start?: boolean;
      parent?: string;
      dependsOn?: string[];
      branch?: string;
      base?: string;
    }>(
      {
        name: "task_create",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description: `Create a tracked NSHerdr task or subtask (with parent). ${createRule}`,
        parameters: {
          type: "object",
          required: ["title", "workspaceMode"],
          properties: {
            title: { type: "string", description: "Concise imperative task title" },
            description: {
              type: "string",
              description: "Self-contained goal, context, decisions, and acceptance criteria",
            },
            executor: {
              type: "string",
              description:
                "Target Bot UUID (defaults to the primary local Bot). Names and addresses must resolve to a Bot UUID.",
            },
            projectId: { type: ["string", "null"], description: "ID from task_list({projectsOnly:true}). Omit for repository matching, null for unassigned." },
            priority: { type: "string", enum: ["high", "medium", "low"], description: "Display only. Do not add prefixes to titles." },
            projectPath: {
              type: "string",
              description: "Absolute path to the target project directory",
            },
            workspaceMode: {
              type: "string",
              enum: ["worktree", "local"],
              description: workspaceRule,
            },
            status: {
              type: "string",
              enum: ["todo"],
              default: "todo",
              description: 'Initial task status (always "todo").',
            },
            start: {
              type: "boolean",
              default: false,
              description: statusRule,
            },
            parent: {
              type: "string",
              description: "Optional parent task `#number` or id to create a subtask",
            },
            dependsOn: {
              type: "array",
              items: { type: "string" },
              description: "Prerequisite task `#number` or ids this task waits on",
            },
            branch: { type: "string", description: "Optional explicit branch name" },
            base: { type: "string", description: "Optional base branch/ref" },
          },
        },
        execute: async (args) => {
          try {
            const title = String(args.title ?? "").trim();
            if (!title) return { text: "task_create requires a non-empty title", isError: true };
            if (args.workspaceMode !== "worktree" && args.workspaceMode !== "local") {
              return { text: workspaceRule, isError: true };
            }
            const status = args.status ?? "todo";
            if (status !== "todo") {
              return {
                text: 'Initial task status must be "todo". Use `start: true` to request immediate execution.',
                isError: true,
              };
            }
            if (args.start !== undefined && typeof args.start !== "boolean") {
              return { text: statusRule, isError: true };
            }
            const start = args.start === true;
            const executor = await this.resolveExecutor(args.executor);
            if (!executor.uuid || !botUuid.test(executor.uuid)) {
              return { text: "task_create could not resolve executor to a Bot UUID", isError: true };
            }
            const projectPath = args.projectPath?.trim() || undefined;

            const deps = Array.isArray(args.dependsOn)
              ? args.dependsOn.map((t) => ({ task: String(t).trim() })).filter((d) => d.task)
              : [];

            const res = await call({
              op: "create",
              payload: {
                tasks: [
                  {
                    title,
                    priority: args.priority,
                    description: args.description?.trim() || undefined,
                    executor,
                    dependsOn: deps,
                    branch: args.branch?.trim() || undefined,
                    base: args.base?.trim() || undefined,
                  },
                ],
                parent: args.parent?.trim() || undefined,
                projectPath,
                projectId: args.projectId,
                status,
                start,
                workspaceMode: args.workspaceMode,
              },
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      task: string;
      title?: string;
      projectId?: string | null;
      priority?: "high" | "medium" | "low" | null;
      description?: string;
      status?: string;
      executor?: string;
      start?: boolean;
      stopRun?: boolean;
    }>(
      {
        name: "task_update",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description:
          "Update a task's title, description, status (`todo|in_progress|in_review|done|blocked|cancelled`), or assigned Megrez Bot (`executor`), or start/stop its run.",
        parameters: {
          type: "object",
          required: ["task"],
          properties: {
            task: { type: "string" },
            title: { type: "string" },
            projectId: { type: ["string", "null"], description: "Project ID, or null to clear" },
            priority: { type: ["string", "null"], enum: ["high", "medium", "low", null], description: "Display only, null to clear" },
            description: { type: "string" },
            status: { type: "string" },
            executor: {
              type: "string",
              description: "Reassign task to another Megrez Bot address (`bot@host`)",
            },
            start: { type: "boolean" },
            stopRun: { type: "boolean" },
          },
        },
        execute: async (args) => {
          try {
            const executor =
              args.executor !== undefined && String(args.executor).trim()
                ? await this.resolveExecutor(args.executor)
                : undefined;
            const res = await call({
              op: "update",
              payload: {
                taskId: String(args.task ?? "").trim(),
                ...(args.title !== undefined ? { title: args.title } : {}),
                projectId: args.projectId,
                priority: args.priority,
                ...(args.description !== undefined ? { description: args.description } : {}),
                ...(args.status !== undefined ? { status: args.status } : {}),
                ...(executor ? { executor } : {}),
                ...(args.start !== undefined ? { start: args.start } : {}),
                ...(args.stopRun !== undefined ? { stopRun: args.stopRun } : {}),
              },
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{ task: string }>(
      {
        name: "task_delete",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description:
          "Delete a task from the NSHerdr Tasks Board by `#number` or task id and release its workspace (fails if a run is currently active).",
        parameters: {
          type: "object",
          required: ["task"],
          properties: {
            task: { type: "string", description: "Task reference such as `#1` or task id" },
          },
        },
        execute: async (args) => {
          try {
            const taskId = String(args.task ?? "").trim();
            if (!taskId) {
              return { text: "task_delete requires a non-empty task reference", isError: true };
            }
            const res = await call({ op: "delete", taskId });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      task: string;
      body: string;
      mentions?: string[];
      wake?: boolean;
    }>(
      {
        name: "task_comment",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description:
          "Post a comment on a task. Steers an active run or wakes a continuation run in the task's session unless `wake: false`.",
        parameters: {
          type: "object",
          required: ["task", "body"],
          properties: {
            task: { type: "string" },
            body: { type: "string" },
            mentions: { type: "array", items: { type: "string" } },
            wake: { type: "boolean" },
          },
        },
        execute: async (args) => {
          try {
            const res = await call({
              op: "comment",
              taskId: String(args.task ?? "").trim(),
              body: String(args.body ?? ""),
              mentions: Array.isArray(args.mentions) ? args.mentions : [],
              wake: args.wake !== false,
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      action?: "add" | "list" | "resolve" | "reopen";
      task: string;
      title?: string;
      body?: string;
      severity?: "low" | "medium" | "high";
      issue?: string;
      status?: "open" | "resolved";
    }>(
      {
        name: "task_issue",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description:
          "File, list, resolve, or reopen structured issues on a task. Automatically attributes the issue author/resolver to the calling Bot (`{ kind: \"agent\", id, name }`).",
        parameters: {
          type: "object",
          required: ["task"],
          properties: {
            action: {
              type: "string",
              enum: ["add", "list", "resolve", "reopen"],
              default: "add",
              description: "Operation to perform (defaults to \"add\").",
            },
            task: {
              type: "string",
              description: "Task reference (e.g. \"#51\" or task id).",
            },
            title: {
              type: "string",
              description: "Optional short issue title (for action=\"add\").",
            },
            body: {
              type: "string",
              description: "Detailed issue description (required for action=\"add\").",
            },
            severity: {
              type: "string",
              enum: ["low", "medium", "high"],
              description: "Optional issue severity (\"low\" | \"medium\" | \"high\").",
            },
            issue: {
              type: "string",
              description: "Issue id or #number (required for action=\"resolve\" or \"reopen\").",
            },
            status: {
              type: "string",
              enum: ["open", "resolved"],
              description: "Optional status filter (for action=\"list\").",
            },
          },
        },
        execute: async (args, tctx) => {
          try {
            const taskId = String(args.task ?? "").trim();
            if (!taskId) {
              return {
                text: "task_issue requires a non-empty task reference (e.g. '#51' or task id).",
                isError: true,
              };
            }
            const action = String(args.action ?? "add").trim() || "add";
            const actor = this.resolveCallerActor(tctx);

            if (action === "list") {
              if (
                args.status !== undefined &&
                args.status !== "open" &&
                args.status !== "resolved"
              ) {
                return {
                  text: "task_issue list status filter must be \"open\" or \"resolved\".",
                  isError: true,
                };
              }
              const res = await call({
                op: "issueList",
                taskId,
                ...(args.status ? { status: args.status } : {}),
              });
              return { text: JSON.stringify(res, null, 2) };
            }

            if (action === "resolve" || action === "reopen") {
              if (!actor) {
                return {
                  text: `task_issue ${action} requires trusted caller identity.`,
                  isError: true,
                };
              }
              const issueId = String(args.issue ?? "").trim();
              if (!issueId) {
                return {
                  text: `task_issue ${action} requires a non-empty issue id or #number.`,
                  isError: true,
                };
              }
              const res = await call({
                op: "issueUpdate",
                taskId,
                issueId,
                status: action === "resolve" ? "resolved" : "open",
                ...(actor ? { actor } : {}),
              });
              return { text: JSON.stringify(res, null, 2) };
            }

            if (action === "add") {
              if (!actor) {
                return {
                  text: "task_issue add requires trusted caller identity.",
                  isError: true,
                };
              }
              const body = String(args.body ?? "").trim();
              if (!body) {
                return {
                  text: "task_issue add requires a non-empty body.",
                  isError: true,
                };
              }
              if (
                args.severity !== undefined &&
                args.severity !== "low" &&
                args.severity !== "medium" &&
                args.severity !== "high"
              ) {
                return {
                  text: "task_issue severity must be \"low\", \"medium\", or \"high\".",
                  isError: true,
                };
              }
              const title =
                typeof args.title === "string" && args.title.trim()
                  ? args.title.trim()
                  : undefined;
              const res = await call({
                op: "issueAdd",
                taskId,
                ...(title ? { title } : {}),
                body,
                ...(args.severity ? { severity: args.severity } : {}),
                ...(actor ? { actor } : {}),
              });
              return { text: JSON.stringify(res, null, 2) };
            }

            return {
              text: `Unsupported task_issue action "${action}". Expected add, list, resolve, or reopen.`,
              isError: true,
            };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      task: string;
      status?: "in_review" | "blocked";
      summary: string;
    }>(
      {
        name: "task_finish",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        allowInSession: (meta) =>
          Boolean(meta.botId && meta.lifelineKey?.startsWith(`task:${meta.botId}:`)),
        description:
          "Hand off the active task run with a clear summary and verdict (`in_review` when completed & verified, or `blocked` when owner input is required).",
        parameters: {
          type: "object",
          required: ["task", "summary"],
          properties: {
            task: { type: "string" },
            status: { type: "string", enum: ["in_review", "blocked"] },
            summary: { type: "string" },
          },
        },
        execute: async (args, tctx) => {
          if (!tctx?.botId || !tctx.lifelineKey?.startsWith(`task:${tctx.botId}:`)) {
            return {
              text: "task_finish is only available in a task session.",
              isError: true,
            };
          }
          try {
            const res = await call({
              op: "finish",
              taskId: String(args.task ?? "").trim(),
              status: args.status ?? "in_review",
              summary: String(args.summary ?? ""),
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );

    await tools.registerTool<{
      action: "add" | "rm";
      task: string;
      dependsOn: string;
      requireDone?: boolean;
    }>(
      {
        name: "task_dep",
        capability: "team-collab",
        annotations: { readOnlyHint: false },
        description: "Add or remove a DAG dependency edge (`task` waits on `dependsOn`).",
        parameters: {
          type: "object",
          required: ["action", "task", "dependsOn"],
          properties: {
            action: { type: "string", enum: ["add", "rm"] },
            task: { type: "string" },
            dependsOn: { type: "string" },
            requireDone: { type: "boolean" },
          },
        },
        execute: async (args) => {
          try {
            const op = args.action === "rm" ? "removeDependency" : "addDependency";
            const res = await call({
              op,
              taskId: String(args.task ?? "").trim(),
              dependsOn: String(args.dependsOn ?? "").trim(),
              dependsOnId: String(args.dependsOn ?? "").trim(),
              requireDone: Boolean(args.requireDone),
            });
            return { text: JSON.stringify(res, null, 2) };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      this.ctx,
    );
  }
}
