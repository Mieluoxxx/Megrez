import type { BotCapabilityProfile, MegrezBotEngine } from "../config.js";

export interface ActiveSessionMeta {
  privateBot?: boolean;
  disabledTools?: ReadonlySet<string>;
  platform?: string;
  channelId?: string;
  userId?: string;
  botId?: string;
  botProfile?: BotCapabilityProfile;
  isMainBot?: boolean;
  lifelineKey?: string;
  isGroup?: boolean;
  roomId?: string;
  isOwner?: boolean;
  allowHostToolsInGroup?: boolean;
  delegatedWorkId?: string;
  delegatedAttemptId?: string;
  delegationRole?: "executor" | "responder";
  accountId?: string;
  verifyMode?: boolean;
  delegationDepth?: number;
  scheduleId?: string;
  scheduleRunId?: number;
  chiefAuthority?: { uuid: string; epoch: number };
}

export class SessionContext {
  private readonly active: Record<MegrezBotEngine, Map<string, ActiveSessionMeta>> = {
    mizar: new Map(),
    agy: new Map(),
  };

  set(engine: MegrezBotEngine, sessionId: string, meta: ActiveSessionMeta) {
    this.active[engine].set(sessionId, meta);
  }

  get(engine: MegrezBotEngine, sessionId: string) {
    return this.active[engine].get(sessionId);
  }

  clear(engine: MegrezBotEngine, sessionId: string) {
    this.active[engine].delete(sessionId);
  }
}
