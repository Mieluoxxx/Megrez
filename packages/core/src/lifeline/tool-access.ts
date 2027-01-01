import { isChannelAssistantProfile } from "../config.js";
import type { LifelineTurnRequest } from "../lifeline.js";
import type { ActiveSessionMeta } from "../agent/session-context.js";
import type { ToolCapabilityDomain } from "../agent/tool-registry.js";

type ToolAccessRequest = Pick<LifelineTurnRequest,
  "bot" | "isMainBot" | "isGroup" | "isOwner" | "allowHostToolsInGroup" | "disabledTools"
> & Partial<Pick<LifelineTurnRequest,
  "lifelineKey" | "verifyMode" | "delegationDepth" | "triggerSource" | "delegatedWorkId"
  | "delegatedAttemptId" | "accountId" | "platform" | "systemReminderSource"
>>;

export function toolAccess(req: ToolAccessRequest): ActiveSessionMeta {
  const verifyMode = req.verifyMode === true || req.triggerSource === "verify";
  const delegationRole: ActiveSessionMeta["delegationRole"] =
    req.delegatedWorkId && req.delegatedAttemptId
      ? "executor"
      : req.triggerSource === "peer" &&
          req.systemReminderSource === "delegation" &&
          !req.delegatedWorkId &&
          (req.delegationDepth ?? 0) < 1
        ? "responder"
        : undefined;
  return {
    botId: req.bot.id,
    lifelineKey: req.lifelineKey,
    delegatedWorkId: req.delegatedWorkId,
    delegatedAttemptId: req.delegatedAttemptId,
    ...(delegationRole ? { delegationRole } : {}),
    accountId: req.accountId,
    botProfile: req.bot.profile ?? (req.isMainBot ? "main" as const : undefined),
    isMainBot: req.isMainBot,
    isGroup: req.isGroup,
    isOwner: req.isOwner,
    allowHostToolsInGroup: req.allowHostToolsInGroup,
    privateBot: req.bot.private,
    ...(verifyMode ? { verifyMode: true } : {}),
    ...(req.delegationDepth !== undefined ? { delegationDepth: req.delegationDepth } : {}),
    disabledTools: new Set([...(req.bot.disabledTools ?? []), ...(req.disabledTools ?? [])]),
  };
}

export function allowedDomains(meta: ActiveSessionMeta): Record<ToolCapabilityDomain, boolean> {
  const owner = meta.isOwner === true;
  const assistant = isChannelAssistantProfile(meta.botProfile);
  const developer = meta.botProfile === "developer";
  return {
    general: true,
    unclassified: false,
    host: !assistant && owner && (!meta.isGroup || Boolean(meta.allowHostToolsInGroup)),
    "team-admin": Boolean(meta.isMainBot) && owner,
    "team-collab": owner && !meta.privateBot,
    "channel-admin": owner && !assistant && !developer,
    "channel-social": !developer,
  };
}
