import type { Context } from "cordis";

export function bindToolPublishers(ctx: Context) {
  ctx.provide("mizar");
  ctx.inject(["mizar"], async (scope) => {
    const bridge = scope.mizar;
    scope.effect(() => () => ctx.agentTools.disconnect());
    await ctx.agentTools.connect((tool) => bridge.registerTool(tool));
  });
}
