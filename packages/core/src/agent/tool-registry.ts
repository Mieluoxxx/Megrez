import type { DynamicToolSpec, ToolInvokeRequest, ToolInvokeResult } from "@mizar/sdk";
import type { Context } from "cordis";
import { allowedDomains } from "../lifeline/tool-access.js";
import type { MegrezBotEngine } from "../config.js";
import type { ActiveSessionMeta, SessionContext } from "./session-context.js";

export const BUILTIN_HOST_TOOLS = ["bash", "write", "edit", "read", "find", "grep", "codemode"] as const;
const hostTools = new Set<string>(BUILTIN_HOST_TOOLS);

export type ToolCapabilityDomain = "host" | "team-admin" | "team-collab" | "channel-admin" | "channel-social" | "general";

export interface ToolExecutionContext extends Omit<ActiveSessionMeta, "disabledTools" | "privateBot"> {
  callId: string;
  sessionId: string | null;
  engine: MegrezBotEngine;
  emitUpdate(preview: string, details?: unknown): Promise<void>;
}

export interface AgentTool<T extends Record<string, unknown> = Record<string, unknown>> extends DynamicToolSpec {
  capability?: ToolCapabilityDomain;
  execute(args: T, ctx: ToolExecutionContext): Promise<ToolInvokeResult | string> | ToolInvokeResult | string;
}

type Dispose = () => Promise<void>;
type Publish = (tool: DynamicToolSpec) => Promise<Dispose> | undefined;

function domain(tool: AgentTool) {
  return tool.capability ?? (hostTools.has(tool.name) ? "host" : "general");
}

export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();
  private publisher?: Publish;
  private readonly publications = new Map<string, Promise<Dispose>>();

  constructor(private readonly sessions: SessionContext) {}

  async connect(publish: Publish) {
    if (this.publisher) throw new Error("A tool publisher is already connected");
    this.publisher = publish;
    try {
      await this.publishPending();
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  async disconnect() {
    this.publisher = undefined;
    await this.unpublishAll();
  }

  async unpublishAll() {
    const pending = [...this.publications.values()];
    this.publications.clear();
    await Promise.allSettled(pending.map(async (task) => (await task)()));
  }

  private async publish(tool: AgentTool) {
    if (!this.publisher || this.publications.has(tool.name)) return;
    const pending = this.publisher(tool);
    if (!pending) return;
    this.publications.set(tool.name, pending);
    await pending;
  }

  async publishPending() {
    await Promise.all(this.definitions().map((tool) => this.publish(tool)));
  }

  async registerTool<T extends Record<string, unknown>>(tool: AgentTool<T>, caller: Context): Promise<Dispose> {
    const name = tool.name;
    if (this.tools.has(name)) throw new Error(`Megrez tool "${name}" is already registered`);
    const entry = tool as AgentTool;
    this.tools.set(name, entry);
    const dispose = async () => {
      if (this.tools.get(name) !== entry) return;
      this.tools.delete(name);
      const pending = this.publications.get(name);
      this.publications.delete(name);
      const unpublish = await pending?.catch(() => undefined);
      await unpublish?.();
    };
    try {
      caller.effect(() => () => { void dispose(); });
      await this.publish(entry);
    } catch (err) {
      await dispose();
      throw err;
    }
    return dispose;
  }

  definitions() {
    return Array.from(this.tools.values());
  }

  namesFor(capability: ToolCapabilityDomain) {
    return this.definitions().filter((tool) => domain(tool) === capability).map((tool) => tool.name);
  }

  isDeferred(name: string) {
    return this.tools.get(name)?.defaultActive === false;
  }

  visible(scope: ActiveSessionMeta) {
    const allowed = allowedDomains(scope);
    return this.definitions().filter((tool) => tool.name !== "find_tools" &&
      !scope.disabledTools?.has(tool.name) && allowed[domain(tool)]);
  }

  async invoke(engine: MegrezBotEngine, req: ToolInvokeRequest, emitUpdate: ToolExecutionContext["emitUpdate"]): Promise<ToolInvokeResult> {
    const meta = req.sessionId ? this.sessions.get(engine, req.sessionId) : undefined;
    const tool = this.tools.get(req.name);
    if (!meta || !tool || (engine === "agy" && req.name === "find_tools") ||
        meta.disabledTools?.has(req.name) || !allowedDomains(meta)[domain(tool)]) {
      return { text: `Permission denied: "${req.name}" is unavailable for this session.`, isError: true };
    }
    try {
      const { disabledTools, privateBot, ...scope } = meta;
      const raw = await tool.execute(req.args ?? {}, {
        ...scope, engine, callId: req.callId, sessionId: req.sessionId, emitUpdate,
      });
      return typeof raw === "string" ? { text: raw } : raw;
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true };
    }
  }
}
