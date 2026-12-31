import { Logger } from "@megrez/core";
import type { Context } from "cordis";

import type { SnowLumaBot } from "./bot.js";
import { registerGroupResourceTools } from "./tools/group-resources.js";
import { registerHistoryAndInfoTools } from "./tools/history-info.js";
import { registerInteractAndAdminTools } from "./tools/interact-admin.js";
import {
  buildSnowLumaPromptSection,
  createSnowLumaToolDeps,
} from "./tools/shared.js";

const logger = new Logger("snowluma");

export async function registerSnowLumaTools(
  ctx: Context,
  opts: {
    getBot: (selfId?: string) => SnowLumaBot | undefined;
    enableRawTool?: boolean;
    forwardThreshold?: number;
  },
): Promise<void> {
  const forwardThreshold = opts.forwardThreshold ?? 400;
  ctx.agentPrompts.add(
    {
      id: "snowluma-qq-capabilities",
      order: 22,
      content: buildSnowLumaPromptSection(forwardThreshold),
    },
    ctx,
  );

  const deps = createSnowLumaToolDeps(ctx, opts.getBot);
  await registerHistoryAndInfoTools(deps);
  await registerGroupResourceTools(deps);
  await registerInteractAndAdminTools(deps, {
    enableRawTool: Boolean(opts.enableRawTool),
  });
  logger.info(
    `Registered SnowLuma tools (autoForward=${forwardThreshold > 0 ? `${forwardThreshold} chars` : "off"})`,
  );
}
