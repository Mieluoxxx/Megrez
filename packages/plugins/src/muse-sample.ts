import type { Context } from "cordis";
import "@megrez/core";

export const name = "muse-sample";

/**
 * Optional sample Koishi plugin showing how to register a custom Mizar tool
 * and dynamic prompt section with automatic Cordis disposal.
 */
export async function apply(ctx: Context): Promise<void> {
  ctx.agentPrompts.add(
    {
      id: "muse-sample-context",
      order: 65,
      render: (sessionId) =>
        `<muse_sample>active_session=${sessionId}</muse_sample>`,
    },
    ctx,
  );

  await ctx.agentTools.registerTool<{ note: string }>(
    {
      name: "muse_note",
      description: "Echo a structured sample note from the muse-sample Koishi plugin.",
      exposure: "direct",
      parameters: {
        type: "object",
        properties: {
          note: { type: "string", description: "Short note text to echo back." },
        },
        required: ["note"],
      },
      async execute(args, tctx) {
        return {
          text: `[muse_note] ${String(args.note ?? "")} (bot=${tctx.botId ?? "default"}, session=${tctx.sessionId ?? "none"})`,
        };
      },
    },
    ctx,
  );
}
