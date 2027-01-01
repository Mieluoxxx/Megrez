import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  expandHomePath,
  resolveMegrezHome,
  type MegrezBotEngine,
} from "./config.js";

/**
 * Core identity tiers of Megrez:
 *  - `chief`: the single authoritative personal butler / central brain that creates & orchestrates bots.
 *  - `bot`:   an autonomous tentacle on a host/workspace that spawns child terminals & concrete workers via `hc`.
 *
 * External messaging channels (QQ, Telegram, etc.) are Koishi plugins attached to a `bot`,
 * never hardcoded core identity tiers.
 */
export type BotHookTier = "chief" | "bot";

export interface ChiefAppointment {
  activeButlerAddress?: string;
  activeButlerUuid?: string;
  butlerEpoch?: number;
}

export interface ResolveHookContext extends ChiefAppointment {
  botId: string;
  botName?: string;
  hostId: string;
  engine: MegrezBotEngine;
  cwd: string;
  explicitTier?: BotHookTier;
  botUuid?: string;
  isMainBot?: boolean;
}

export function resolveChiefAddress(activeButlerAddress?: string): string | undefined {
  const clean = activeButlerAddress?.trim();
  return clean || undefined;
}

export function hasValidChiefAppointment(appointment: ChiefAppointment): boolean {
  const address = resolveChiefAddress(appointment.activeButlerAddress);
  const uuid = appointment.activeButlerUuid?.trim() ?? "";
  const epoch = appointment.butlerEpoch;
  return Boolean(
    address &&
      uuid &&
      typeof epoch === "number" &&
      Number.isInteger(epoch) &&
      epoch > 0,
  );
}

export function isAppointedChief(
  botAddress: string,
  botUuid: string | undefined,
  appointment: ChiefAppointment,
): boolean {
  if (!hasValidChiefAppointment(appointment)) return false;
  const appointeeAddress = resolveChiefAddress(appointment.activeButlerAddress);
  const appointeeUuid = appointment.activeButlerUuid?.trim().toLowerCase() ?? "";
  const localUuid = botUuid?.trim().toLowerCase() ?? "";
  if (!appointeeAddress || !appointeeUuid || !localUuid) return false;
  return (
    botAddress.trim().toLowerCase() === appointeeAddress.toLowerCase() &&
    localUuid === appointeeUuid
  );
}

export function resolveDisplayedChief(appointment: ChiefAppointment): string | undefined {
  if (!hasValidChiefAppointment(appointment)) return undefined;
  return resolveChiefAddress(appointment.activeButlerAddress);
}

export function resolveBotHookTier(ctx: ResolveHookContext): BotHookTier {
  if (ctx.isMainBot !== true) return "bot";
  const address = `${ctx.botId}@${ctx.hostId}`;
  return isAppointedChief(address, ctx.botUuid, ctx) ? "chief" : "bot";
}

function readOptionalText(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function loadHookOverride(opts: {
  botId?: string;
  cwd: string;
  engine: MegrezBotEngine;
  tier: BotHookTier;
}): string | null {
  const cwd = path.resolve(expandHomePath(opts.cwd));
  const engineDir = opts.engine === "agy" ? ".agy" : ".mizar";
  const megHome = resolveMegrezHome();
  const candidates = [
    ...(opts.botId ? [path.join(megHome, "bots", opts.botId, "hook.md")] : []),
    path.join(cwd, engineDir, "megrez-hook.md"),
    path.join(cwd, ".agents", "megrez-hook.md"),
    path.join(megHome, "hooks", `${opts.tier}.md`),
  ];
  for (const p of candidates) {
    const content = readOptionalText(p);
    if (content) return content;
  }
  return null;
}

export function renderRoleSessionHook(ctx: ResolveHookContext): {
  tier: BotHookTier;
  text: string;
} {
  const tier = resolveBotHookTier(ctx);
  const address = `${ctx.botId}@${ctx.hostId}`;
  const chiefAddr = resolveDisplayedChief(ctx);
  const chiefLabel = chiefAddr ?? "vacant";

  const custom = loadHookOverride({
    botId: ctx.botId,
    cwd: ctx.cwd,
    engine: ctx.engine,
    tier,
  });
  if (custom) {
    return { tier, text: custom };
  }

  if (tier === "chief") {
    return {
      tier,
      text: [
        '<session_hook tier="chief">',
        `Identity Anchor: address=${address} | role=unique_personal_chief | engine=${ctx.engine} | cwd=${ctx.cwd}`,
        "- You are the single personal Chief (Central Brain) of this Megrez Octopus cluster, orchestrating persistent bots across hosts and spawning concrete `hc` child terminals when needed.",
        "- Read the relevant built-in skill (`megrez-chief`, `megrez-hc`, `megrez-collab`, `megrez-ops`) on demand before executing cluster management, `hc` worker spawning, or recovery workflows.",
        "- Legacy `botctl`, `fleet.json`, `fleet-hub`, and `mizar-host` are permanently retired — never invoke or recreate them.",
        "</session_hook>",
      ].join("\n"),
    };
  }

  const engineNote =
    ctx.engine === "agy"
      ? "Running on Antigravity ACP (`agy`) bound to this workspace; Megrez memory & federation tools are exposed via the `megrez` MCP server."
      : "Running on Mizar in codemode-only mode; invoke tools inside `codemode` via `await tools.*`.";

  return {
    tier,
    text: [
      '<session_hook tier="bot">',
      `Identity Anchor: address=${address} | role=autonomous_bot | engine=${ctx.engine} | cwd=${ctx.cwd} | chief=${chiefLabel}`,
      `- ${engineNote}`,
      chiefAddr
        ? `- You are an autonomous tentacle Bot owning your bound workspace and host domain. Read \`megrez-hc\` on demand before spawning child terminals/workers via \`hc\`, and \`megrez-collab\` when coordinating with peers or reporting to \`${chiefAddr}\`. Do not alter cluster topology unless explicitly instructed by the owner.`
        : "- You are an autonomous tentacle Bot owning your bound workspace and host domain. Read `megrez-hc` on demand before spawning child terminals/workers via `hc`, and `megrez-collab` when coordinating with peers. No Chief is currently appointed; do not report to or assume any Chief. Do not alter cluster topology unless explicitly instructed by the owner.",
      "</session_hook>",
    ].join("\n"),
  };
}

export interface HcWorkerHookContext {
  ownerBot: string;
  terminalId?: string;
  workId?: string;
}

/**
 * Context block injected on SessionStart when a coding agent runs inside an `hc`
 * child terminal tagged with `labels.owner_bot` (or `MEGREZ_OWNER_BOT`).
 */
export function renderHcWorkerContextHook(ctx: HcWorkerHookContext): string {
  const owner = ctx.ownerBot.trim();
  if (!owner) return "";
  const attrs = [`owner_bot="${owner}"`];
  if (ctx.terminalId?.trim()) attrs.push(`terminal="${ctx.terminalId.trim()}"`);
  if (ctx.workId?.trim()) attrs.push(`work_id="${ctx.workId.trim()}"`);
  return [
    `<hc_worker_context ${attrs.join(" ")}>`,
    `- This terminal is an \`hc\` child worker owned by Megrez Bot \`${owner}\` (not a parent \`hc\` terminal).`,
    `- Megrez Daemon automatically forwards your \`done\` / \`blocked\` / \`error\` / \`finished\` events to \`${owner}\`'s Inbox.`,
    `- For mid-task questions, blockers, or explicit progress reports, send directly via \`megrez bot send ${owner} "..."\` (do NOT attempt \`hc send\` to a parent terminal).`,
    "</hc_worker_context>",
  ].join("\n");
}

/**
 * Formats a SessionStart hook payload in the exact strict JSON contract required by each engine:
 *  - Mizar (Agent Plugins 1.1): `{ "additional_context": "..." }` (blank stdout for no-op)
 *  - Antigravity (`agy` protojson): `{ "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }`
 */
export function formatEngineSessionStartOutput(engine: MegrezBotEngine, text: string): string {
  const clean = text.trim();
  if (!clean) return "";
  if (engine === "agy") {
    return JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: clean,
          },
        },
      ],
    });
  }
  return JSON.stringify({
    additional_context: clean,
  });
}
