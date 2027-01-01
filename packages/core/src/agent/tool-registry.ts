import type { DynamicToolSpec, ToolInvokeRequest, ToolInvokeResult } from "@mizar/sdk";
import type { Context } from "cordis";
import { allowedDomains } from "../lifeline/tool-access.js";
import { isDelegationDispatchTool, isReadOnlyTool, TRUSTEE_FORBIDDEN_TOOLS } from "../delegation.js";
import { isChannelAssistantProfile, type MegrezBotEngine } from "../config.js";
import type { ActiveSessionMeta, SessionContext } from "./session-context.js";

export const BUILTIN_HOST_TOOLS = ["bash", "write", "edit", "read", "find", "grep", "codemode"] as const;
const hostTools = new Set<string>(BUILTIN_HOST_TOOLS);
const TRUSTEE_HOST_READONLY_TOOLS = new Set<string>(["read", "find", "grep"]);
const GENERAL_FALLBACK_TOOLS = new Set([
  "remember",
  "propose_memory",
  "recall",
  "replace_memory",
  "forget",
  "review_proposals",
]);

export type ToolCapabilityDomain = "host" | "team-admin" | "team-collab" | "channel-admin" | "channel-social" | "general" | "unclassified";

export interface ToolExecutionContext extends Omit<ActiveSessionMeta, "disabledTools" | "privateBot"> {
  callId: string;
  sessionId: string | null;
  engine: MegrezBotEngine;
  emitUpdate(preview: string, details?: unknown): Promise<void>;
}

export interface AgentTool<T extends Record<string, unknown> = Record<string, unknown>> extends DynamicToolSpec {
  capability?: ToolCapabilityDomain;
  allowInSession?: (meta: ActiveSessionMeta) => boolean;
  execute(args: T, ctx: ToolExecutionContext): Promise<ToolInvokeResult | string> | ToolInvokeResult | string;
}

export type ToolPolicySpec = Pick<AgentTool, "name" | "capability" | "annotations" | "allowInSession">;

type Dispose = () => Promise<void>;
type Publish = (tool: DynamicToolSpec) => Promise<Dispose> | undefined;

function domain(tool: ToolPolicySpec): ToolCapabilityDomain {
  if (tool.capability) return tool.capability;
  if (hostTools.has(tool.name)) return "host";
  if (tool.annotations?.readOnlyHint === true || GENERAL_FALLBACK_TOOLS.has(tool.name)) {
    return "general";
  }
  return "unclassified";
}

export function hostBuiltinPolicySpecs(codemodeOnly = false): ToolPolicySpec[] {
  return BUILTIN_HOST_TOOLS
    .filter((name) => !codemodeOnly || name !== "codemode")
    .map((name) => ({
      name,
      capability: "host" as const,
      annotations: { readOnlyHint: isReadOnlyTool({ name }) },
    }));
}

export function authorizedToolNameSet(
  meta: ActiveSessionMeta,
  agentTools: readonly ToolPolicySpec[],
): Set<string> {
  const names = new Set<string>();
  for (const spec of [...hostBuiltinPolicySpecs(), ...agentTools]) {
    if (toolAuthorized(meta, spec)) names.add(spec.name);
  }
  return names;
}

export function toolAuthorized(meta: ActiveSessionMeta, tool: ToolPolicySpec): boolean {
  if (meta.disabledTools?.has(tool.name)) return false;
  const role = meta.delegationRole;
  const toolDomain = domain(tool);
  const trusteeTool =
    role === "executor"
      ? tool.name === "ask_back"
      : role === "responder"
        ? tool.name === "answer_work"
        : false;
  if (meta.verifyMode === true && !isReadOnlyTool(tool)) return false;
  if ((role || meta.verifyMode === true) && (tool.name.startsWith("mcp__") || /proxy/i.test(tool.name))) {
    return false;
  }
  if (role) {
    if (!trusteeTool) {
      if (TRUSTEE_FORBIDDEN_TOOLS.has(tool.name)) return false;
      if (
        toolDomain === "team-admin" ||
        toolDomain === "channel-admin" ||
        toolDomain === "unclassified"
      ) return false;
      if (!isReadOnlyTool(tool)) return false;
      const domains = allowedDomains(meta);
      if (toolDomain === "host") {
        if (isChannelAssistantProfile(meta.botProfile)) return false;
        if (!TRUSTEE_HOST_READONLY_TOOLS.has(tool.name)) return false;
      } else if (toolDomain !== "team-collab" && !domains[toolDomain]) {
        return false;
      }
    }
  } else if (!allowedDomains(meta)[toolDomain]) {
    return false;
  }
  if (tool.allowInSession && !tool.allowInSession(meta)) return false;
  if ((meta.delegationDepth ?? 0) >= 1 && isDelegationDispatchTool(tool.name)) return false;
  return true;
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
    return this.definitions().filter((tool) => tool.name !== "find_tools" &&
      toolAuthorized(scope, tool));
  }

  async invoke(engine: MegrezBotEngine, req: ToolInvokeRequest, emitUpdate: ToolExecutionContext["emitUpdate"]): Promise<ToolInvokeResult> {
    const meta = req.sessionId ? this.sessions.get(engine, req.sessionId) : undefined;
    const tool = this.tools.get(req.name);
    if (!meta || !tool || (engine === "agy" && req.name === "find_tools") ||
        !toolAuthorized(meta, tool)) {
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
