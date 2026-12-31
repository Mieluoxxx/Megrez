import { isChannelAssistantProfile } from "../config.js";
import type { LifelineTurnRequest } from "../lifeline.js";
import type { ActiveSessionMeta } from "../agent/session-context.js";
import type { ToolCapabilityDomain } from "../agent/tool-registry.js";

export function toolAccess(req: Pick<LifelineTurnRequest,
  "bot" | "isMainBot" | "isGroup" | "isOwner" | "allowHostToolsInGroup" | "disabledTools"
>) {
  return {
    botProfile: req.bot.profile ?? (req.isMainBot ? "main" as const : undefined),
    isMainBot: req.isMainBot,
    isGroup: req.isGroup,
    isOwner: req.isOwner,
    allowHostToolsInGroup: req.allowHostToolsInGroup,
    privateBot: req.bot.private,
    disabledTools: new Set([...(req.bot.disabledTools ?? []), ...(req.disabledTools ?? [])]),
  };
}

export function allowedDomains(meta: ActiveSessionMeta): Record<ToolCapabilityDomain, boolean> {
  const owner = meta.isOwner === true;
  const assistant = isChannelAssistantProfile(meta.botProfile);
  const developer = meta.botProfile === "developer";
  return {
    general: true,
    host: !assistant && owner && (!meta.isGroup || Boolean(meta.allowHostToolsInGroup)),
    "team-admin": Boolean(meta.isMainBot) && owner,
    "team-collab": owner && !meta.privateBot,
    "channel-admin": owner && !assistant && !developer,
    "channel-social": !developer,
  };
}
