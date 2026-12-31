import { allowedDomains } from "./tool-access.js";
import type { Context } from "cordis";
import { BUILTIN_HOST_TOOLS } from "../agent/tool-registry.js";
import type { EngineTurn } from "./turn.js";

export function sessionToolPolicy(
  { mizar, agentTools }: Context,
  { sessionId, req, hookResult, toolScope }: EngineTurn,
) {
  const baseDisabled = toolScope.disabledTools;
  const allowed = allowedDomains(toolScope);

  const dynamicDisable = new Set<string>(baseDisabled);
  const dynamicEnable = new Set<string>([
    ...(req.bot.activeTools ?? []),
    ...(hookResult.extraEnabledTools ?? []),
  ]);
  const activatedDeferred = mizar.getActivatedTools(sessionId);
  const allowedDeferred = new Set<string>();

  const applyDomain = (tools: readonly string[], allowed: boolean) => {
    for (const t of tools) {
      if (!allowed || baseDisabled.has(t)) {
        dynamicDisable.add(t);
        dynamicEnable.delete(t);
        continue;
      }
      if (agentTools.isDeferred(t)) {
        allowedDeferred.add(t);
        const autoEnableDelegated =
          t === "ask_back" && Boolean(req.delegatedWorkId);
        if (activatedDeferred.has(t) || autoEnableDelegated) {
          dynamicEnable.add(t);
        }
      } else {
        dynamicEnable.add(t);
      }
    }
  };

  const hostBuiltinTools = mizar.codemodeOnly
    ? BUILTIN_HOST_TOOLS.filter((t) => t !== "codemode")
    : BUILTIN_HOST_TOOLS;
  applyDomain([...hostBuiltinTools, ...agentTools.namesFor("host")], allowed.host);
  applyDomain(agentTools.namesFor("team-admin"), allowed["team-admin"]);
  applyDomain(agentTools.namesFor("team-collab"), allowed["team-collab"]);
  applyDomain(agentTools.namesFor("channel-admin"), allowed["channel-admin"]);
  applyDomain(agentTools.namesFor("channel-social"), allowed["channel-social"]);
  for (const name of baseDisabled) dynamicEnable.delete(name);
  if (mizar.codemodeOnly && !baseDisabled.has("codemode")) {
    if (allowed.host || dynamicEnable.size > 0 || allowedDeferred.size > 0) {
      dynamicDisable.delete("codemode");
      dynamicEnable.add("codemode");
    } else {
      dynamicDisable.add("codemode");
      dynamicEnable.delete("codemode");
    }
  }

  mizar.setAllowedDeferredTools(sessionId, allowedDeferred);

  const disableArr = Array.from(dynamicDisable).sort();
  const enableArr = Array.from(dynamicEnable).sort();
  const toolPolicySig = `${disableArr.join(",")}||${enableArr.join(",")}`;
  return { disable: disableArr, enable: enableArr, signature: toolPolicySig };
}
