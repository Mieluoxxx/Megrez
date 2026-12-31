import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import { expandHomePath, resolveMegrezHome, type MegrezBotConfig } from "../config.js";

function botDirectory(id: string) {
  return path.join(resolveMegrezHome(), "bots", id);
}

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
      identity_path: path.join(defaultWs, "SOUL.md"),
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
    butler_epoch: ctx.federation?.butlerEpoch ?? 1,
    skills_dir: bundle.skillsDir,
    hook_path: bundle.hookPath,
    hook_text: bundle.hookText,
    skills: bundle.skills,
  };
}

export async function dispatchBotRpc(
  ctx: Context,
  bot: MegrezBotConfig,
  method: string,
  params: Record<string, unknown>,
  emit: (event: string, payload: Record<string, unknown>) => void,
) {
  switch (method) {
    case "bot.profile":
    case "bot.inspect":
      return describeBot(ctx, bot, method);
    case "bot.rename": {
      const nextName = String(params.name ?? "").trim();
      if (!nextName) throw new Error("名称不能为空");
      const updated: MegrezBotConfig = { ...bot, name: nextName };
      ctx.team?.upsertBotDirect(updated);
      emit("bot.updated", { id: bot.id, name: nextName });
      void ctx.federation?.advertiseLocalHost().catch(() => undefined);
      return { ok: true, id: bot.id, name: nextName };
    }

    case "bot.set_workspace": {
      const raw = String(params.cwd ?? params.workspace ?? "").trim();
      const defaultDir = botDirectory(bot.id);
      const nextDir = !raw || raw === "default" ? defaultDir : path.resolve(expandHomePath(raw));
      if (!existsSync(nextDir)) {
        if (nextDir === defaultDir) {
          mkdirSync(nextDir, { recursive: true });
        } else {
          throw new Error(`目录不存在: ${nextDir}`);
        }
      } else if (!statSync(nextDir).isDirectory()) {
        throw new Error(`路径不是目录: ${nextDir}`);
      }
      const updated: MegrezBotConfig = { ...bot, cwd: nextDir };
      ctx.team?.upsertBotDirect(updated);
      ctx.lifeline.syncBotBundle(updated);
      emit("bot.updated", { id: bot.id, cwd: nextDir, workspace: nextDir });
      void ctx.federation?.advertiseLocalHost().catch(() => undefined);
      return { ok: true, id: bot.id, cwd: nextDir, workspace: nextDir };
    }

    case "bot.identity.read": {
      const soulPath = path.join(botDirectory(bot.id), "SOUL.md");
      const content = existsSync(soulPath)
        ? readFileSync(soulPath, "utf8")
        : [bot.identity ?? "", bot.personality ?? ""].filter(Boolean).join("\n\n");
      return { path: soulPath, content, machine: ctx.federation?.hostId ?? "local" };
    }

    case "bot.identity.write": {
      const content = String(params.content ?? "");
      const soulPath = path.join(botDirectory(bot.id), "SOUL.md");
      mkdirSync(path.dirname(soulPath), { recursive: true });
      writeFileSync(soulPath, content, "utf8");
      const updated: MegrezBotConfig = { ...bot, identity: content };
      ctx.team?.upsertBotDirect(updated);
      emit("bot.identity_updated", { id: bot.id, path: soulPath });
      return { ok: true, path: soulPath };
    }

    case "bot.create": {
      const id = String(params.id ?? "").trim();
      const name = String(params.name ?? id).trim();
      if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error("Invalid bot id");
      const rawEngine = typeof params.engine === "string" ? params.engine.trim().toLowerCase() : "mizar";
      const engine = rawEngine === "agy" ? "agy" : "mizar";
      const rawCwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : "";
      const cwd = rawCwd ? path.resolve(expandHomePath(rawCwd)) : botDirectory(id);
      mkdirSync(cwd, { recursive: true });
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
      const saved = ctx.team?.upsertBotDirect(created) ?? created;
      ctx.lifeline.syncBotBundle(saved);
      void ctx.federation?.advertiseLocalHost().catch(() => undefined);
      return { ok: true, bot: saved };
    }

    case "bot.delete": {
      const targetId = String(params.id ?? "").trim();
      if (!targetId) throw new Error("bot id is required");
      const removed = ctx.team?.removeBotDirect(targetId) ?? false;
      void ctx.federation?.advertiseLocalHost().catch(() => undefined);
      return { ok: true, removed };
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
