import type { HistoryMessage, ImageAttachment, McpServerStatus, ReasoningEffort, TokenUsage } from "@mizar/sdk";
import type { MaterializedBotBundle } from "../bot-bundle.js";
import type { ModelSelection } from "../bot-config/values.js";
import type { MegrezBotConfig, MegrezBotEngine } from "../config.js";
import type { EngineTurn, TurnModel, TurnOutcome } from "../lifeline/turn.js";
import type { ActiveSessionMeta } from "./session-context.js";

export interface EngineCapabilities {
  steer: boolean;
  steerImages: boolean;
  resumeTurn: boolean;
  nativeInbox: boolean;
  compact: boolean;
  dynamicPrompt: boolean;
  nativeHandoff: boolean;
  idleUnload: boolean;
  stewardSwitch: boolean;
  toolDiscovery: boolean;
  hostLlm: boolean;
  externalMcp: boolean;
}

export interface SessionSetup {
  lifelineKey: string;
  bot: MegrezBotConfig;
  cwd: string;
  bundle(): MaterializedBotBundle;
  isGroup: boolean;
  userId?: string;
  roomId?: string;
  extraPromptSection?: string;
  discovery: ActiveSessionMeta;
}

export interface SessionOpen {
  part: number;
  existing?: string;
  handoff?: () => string | undefined;
}

export interface EngineHistory {
  messages: HistoryMessage[];
  lastSeq: number;
}

export interface EnginePressure {
  estimatedTokens: number;
  contextWindow: number;
  ratio: number;
}

export interface InboxResult {
  accepted: boolean;
  messageId?: string;
  reason?: "idle" | "unsupported" | "attachments" | "in_progress" | "rejected" | "injection_failed";
}

export interface EngineEvents {
  activity(sessionId: string, usage?: TokenUsage): void;
  sealed(sessionId: string, title?: string | null, summary?: string | null): void;
  wake(sessionId: string): void;
  sleep(sessionId: string, canResume: boolean): void;
}

export interface EngineSubscription {
  busy(sessionId: string): boolean;
  running(sessionId: string): boolean;
  holdsTurn(sessionId: string): boolean;
  dispose(): void;
}

export interface AgentEngine {
  subscribe?(events: EngineEvents): EngineSubscription;
  shouldSwitch?(opts: ModelSelection & { messages: HistoryMessage[]; checkpoints: number; isGroup: boolean }): Promise<boolean>;
  readonly id: MegrezBotEngine;
  protocol(): { name: string; version: string; bridge: string };
  onPressure?(listener: (sid: string, used: number, size: number) => void): () => void;
  restart?(): Promise<void>;
  listTools(scope: ActiveSessionMeta): Promise<Array<{ name: string; description: string; exposure?: string }>>;
  mcpStatus?(): Promise<McpServerStatus[]>;
  capabilities(sessionId?: string): EngineCapabilities;
  available(): boolean;
  open(setup: SessionSetup, options: SessionOpen): Promise<string>;
  resetMemory?(sessionId: string): void;
  release(sessionId: string): Promise<void>;
  resolveModel(selection: ModelSelection, effort?: ReasoningEffort): Promise<TurnModel>;
  execute(turn: EngineTurn, setup: SessionSetup): Promise<TurnOutcome>;
  history(sessionId: string, cwd: string, limit: number): Promise<EngineHistory | null>;
  pressure(sessionId: string, model?: ModelSelection): Promise<EnginePressure | null>;
  steer(sessionId: string, input: string, metadata?: Record<string, unknown>, images?: ImageAttachment[]): Promise<InboxResult>;
  cancel(sessionId: string): Promise<boolean>;
  compact(sessionId: string, cwd: string, model: ModelSelection, checkpoint: () => number, focus?: string): Promise<string>;
  inbox?: {
    followup(sessionId: string, input: string, platform: string): Promise<InboxResult>;
    remove(sessionId: string, messageId: string): Promise<{ removed: boolean }>;
  };
  seal?(sessionId: string, part: number, model: ModelSelection, overflow: boolean): Promise<string | undefined>;
}
