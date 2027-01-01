import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import { expandHomePath, type MegrezBotConfig } from "../config.js";
import { botDirectory, readSoul, soulPath, writeSoul } from "../identity/soul.js";

function describeBot(ctx: Context, bot: MegrezBotConfig, method: "bot.profile" | "bot.inspect") {
  const hostId = ctx.federation?.hostId ?? "local";
  const cwd = bot.cwd ?? ctx.lifeline.workspaceRoot;
  const bundle = ctx.lifeline.syncBotBundle(bot);
  const common = {
    id: bot.id,
    uuid: bot.uuid ?? null,
    name: bot.name || bot.id,
    role: bot.role ?? "",
    engine: bot.engine ?? "mizar",
    tier: bundle.tier,
    cwd,
    bundle_dir: bundle.bundleDir,
    plugins: bundle.plugins,
  };
  if (method === "bot.profile") {
    const defaultWs = botDirectory(bot.id);
    return {
      ...common,
      rank: ctx.team?.isMainBot(bot.id) ? "chief" : "sub",
      host_machine: hostId,
      workspace: cwd,
      default_workspace: defaultWs,
      is_custom_workspace: cwd !== defaultWs && cwd !== ctx.lifeline.workspaceRoot,
      identity_path: soulPath(bot.id),
      skills: bundle.skills.map((s) => s.name),
    };
  }
  return {
    ...common,
    address: bundle.address,
    host_id: hostId,
    profile: bot.profile ?? (ctx.team?.isMainBot(bot.id) ? "main" : "developer"),
    active_chief: bundle.activeChief,
    active_butler: bundle.activeChief,
    butler_epoch: ctx.federation?.butlerEpoch ?? 0,
    skills_dir: bundle.skillsDir,
    hook_path: bundle.hookPath,
    hook_text: bundle.hookText,
    skills: bundle.skills,
  };
}

export async function dispatchBotRpc(
  ctx: Context,
  bot: MegrezBotConfig | null,
  method: string,
  params: Record<string, unknown>,
  emit: (event: string, payload: Record<string, unknown>) => void,
) {
  if (method === "bot.create") {
    const team = ctx.team;
    if (!team) throw new Error("Team service unavailable");
    const id = String(params.id ?? "").trim();
    const name = String(params.name ?? id).trim();
    const rawEngine = typeof params.engine === "string" ? params.engine.trim().toLowerCase() : "mizar";
    const engine = rawEngine === "agy" ? "agy" : "mizar";
    const rawCwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : "";
    const cwd = rawCwd ? path.resolve(expandHomePath(rawCwd)) : botDirectory(id);
    const created: MegrezBotConfig = {
      id,
      name,
      engine,
      role: typeof params.role === "string" ? params.role : "",
      profile: (typeof params.profile === "string" ? params.profile : "developer") as MegrezBotConfig["profile"],
      cwd,
      ...(typeof params.provider === "string" && params.provider ? { provider: params.provider } : {}),
      ...(typeof params.model === "string" && params.model ? { model: params.model } : {}),
    };
    const saved = team.createBotDirect(created, "");
    ctx.lifeline.syncBotBundle(saved);
    ctx.federation?.scheduleControlPlaneSync();
    return { ok: true, bot: saved };
  }
  if (!bot) throw new Error("Bot target is required");
  if (
    method === "bot.delete" ||
    method === "bot.inspect" ||
    method === "bot.set_workspace" ||
    method === "bot.rename" ||
    method === "bot.recover"
  ) {
    const expected = typeof params.expected_bot_uuid === "string" ? params.expected_bot_uuid.trim() : "";
    const actual = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!expected || !actual || expected.toLowerCase() !== actual.toLowerCase()) {
      throw new Error(`Bot UUID mismatch for "${bot.id}"`);
    }
  }
  switch (method) {
    case "bot.profile":
    case "bot.inspect":
      return describeBot(ctx, bot, method);
    case "bot.rename": {
      const team = ctx.team;
      if (!team) throw new Error("Team service unavailable");
      const nextName = String(params.name ?? "").trim();
      if (!nextName) throw new Error("名称不能为空");
      const updated = team.upsertBotDirect({ ...bot, name: nextName });
      emit("bot.updated", { id: updated.id, name: updated.name });
      ctx.federation?.scheduleControlPlaneSync();
      return { ok: true, id: updated.id, name: updated.name };
    }

    case "bot.set_workspace": {
      const team = ctx.team;
      if (!team) throw new Error("Team service unavailable");
      const raw = String(params.cwd ?? params.workspace ?? "").trim();
      const defaultDir = botDirectory(bot.id);
      const nextDir = !raw || raw === "default" ? defaultDir : path.resolve(expandHomePath(raw));
      if (nextDir !== defaultDir && !existsSync(nextDir)) {
        throw new Error(`目录不存在: ${nextDir}`);
      }
      if (existsSync(nextDir) && !statSync(nextDir).isDirectory()) {
        throw new Error(`路径不是目录: ${nextDir}`);
      }
      const updated = team.upsertBotDirect({ ...bot, cwd: nextDir });
      ctx.lifeline.syncBotBundle(updated);
      emit("bot.updated", { id: updated.id, cwd: nextDir, workspace: nextDir });
      ctx.federation?.scheduleControlPlaneSync();
      return { ok: true, id: updated.id, cwd: nextDir, workspace: nextDir };
    }

    case "bot.identity.read": {
      const content = readSoul(bot.id);
      return { path: soulPath(bot.id), content: content ?? "", exists: content !== null, machine: ctx.federation?.hostId ?? "local" };
    }

    case "bot.identity.write": {
      if (typeof params.content !== "string") throw new Error("Identity content is required");
      writeSoul(bot.id, params.content);
      const file = soulPath(bot.id);
      emit("bot.identity_updated", { id: bot.id, path: file });
      return { ok: true, path: file };
    }

    case "bot.delete": {
      const team = ctx.team;
      if (!team) throw new Error("Team service unavailable");
      if (typeof params.id !== "undefined") {
        if (typeof params.id !== "string" || params.id.trim() !== bot.id) {
          throw new Error(`Conflicting bot target for bot.delete: expected "${bot.id}"`);
        }
      }
      const removed = team.removeBotDirect(bot.id);
      if (!removed) throw new Error(`Bot "${bot.id}" not found.`);
      ctx.federation?.scheduleControlPlaneSync();
      return { ok: true, removed: true };
    }

    case "bot.health":
      return { backend: "megrez-lifeline", breaker: { state: "closed", consecutiveCrashes: 0 } };

    case "bot.recover": {
      const dmKey = `dm:${bot.id}`;
      const level = String(params.level ?? "restart");
      await ctx.lifeline.stopTurn(dmKey, { clearQueue: level === "full_reset" });
      if (level === "restart") await ctx.lifeline.restartEngine(bot);
      if (level === "reset_session" || level === "full_reset") {
        await ctx.lifeline.startNewPart(dmKey, { bot, withHandoff: false, reason: "manual" });
      }
      emit("turn.state", { session_id: dmKey, state: "idle", reason: "reset", turn: 0, step: 0 });
      return { ok: true, level, session_id: dmKey };
    }

    default:
      throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
  }
}
