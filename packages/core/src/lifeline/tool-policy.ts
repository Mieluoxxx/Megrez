import type { Context } from "cordis";
import { hostBuiltinPolicySpecs, toolAuthorized, type ToolPolicySpec } from "../agent/tool-registry.js";
import type { EngineTurn } from "./turn.js";

export function sessionToolPolicy(
  { mizar, agentTools }: Context,
  { sessionId, req, hookResult, toolScope }: EngineTurn,
) {
  const baseDisabled = toolScope.disabledTools;
  const dynamicDisable = new Set<string>(baseDisabled);
  const dynamicEnable = new Set<string>([
    ...(req.bot.activeTools ?? []),
    ...(hookResult.extraEnabledTools ?? []),
  ]);
  const activatedDeferred = mizar.getActivatedTools(sessionId);
  const allowedDeferred = new Set<string>();
  const specs: ToolPolicySpec[] = [
    ...hostBuiltinPolicySpecs(mizar.codemodeOnly),
    ...agentTools.definitions(),
  ];
  const authorizedNames = new Set<string>();

  for (const tool of specs) {
    const name = tool.name;
    if (!toolAuthorized(toolScope, tool)) {
      dynamicDisable.add(name);
      dynamicEnable.delete(name);
      continue;
    }
    authorizedNames.add(name);
    if (agentTools.isDeferred(name)) {
      allowedDeferred.add(name);
      const autoEnableDelegated =
        (name === "ask_back" &&
          Boolean(req.delegatedWorkId && req.delegatedAttemptId)) ||
        (name === "answer_work" &&
          req.triggerSource === "peer" &&
          req.systemReminderSource === "delegation" &&
          !req.delegatedWorkId &&
          (req.delegationDepth ?? 0) < 1);
      if (activatedDeferred.has(name) || autoEnableDelegated || dynamicEnable.has(name)) {
        dynamicEnable.add(name);
      }
    } else {
      dynamicEnable.add(name);
    }
  }
  if (toolScope.delegationRole || toolScope.verifyMode === true) {
    for (const name of [...dynamicEnable]) {
      if (!authorizedNames.has(name)) dynamicEnable.delete(name);
    }
  }
  for (const name of baseDisabled) dynamicEnable.delete(name);
  if (mizar.codemodeOnly && !baseDisabled.has("codemode")) {
    if (dynamicEnable.size > 0 || allowedDeferred.size > 0) {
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
