import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { setMaxListeners } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";

import type { Context } from "cordis";

import {
  expandHomePath,
  resolveMegrezHome,
} from "./config.js";
import { collectTeams, type TeamLifelineSummary, type TeamSummaryRow } from "./team-view.js";
export type { TeamLifelineSummary, TeamSummaryRow };
import { Service } from "./runtime.js";
import { controlBotConfig, listControlBots, resolveControlBot } from "./control/bots.js";
import { ControlApprovals } from "./control/approvals.js";
import { controlTurn, streamChat } from "./control/chat.js";
import { controlHistory, controlMemory, controlStatus, inspectGuard } from "./control/queries.js";
import type { WorkCommand } from "./team-tools.js";

export function resolveDefaultControlSocketPath(): string {
  return path.join(resolveMegrezHome(), "control.sock");
}

export interface ControlServiceConfig {
  /** Unix socket path (default `~/.megrez/control.sock`); set `false` to disable */
  socketPath?: string | false;
  /** Optional hook invoked by `POST /shutdown` (defaults to `ctx.stop()`) */
  onShutdown?: () => Promise<void> | void;
}

async function isSocketActive(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  return new Promise<boolean>((resolve) => {
    const conn = net.createConnection(socketPath);
    const done = (alive: boolean) => {
      conn.destroy();
      resolve(alive);
    };
    conn.once("connect", () => done(true));
    conn.once("error", () => done(false));
    conn.setTimeout(500, () => done(false));
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 32 * 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendUnknownShutdown(res: http.ServerResponse): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.setHeader("connection", "close");
  sendJson(res, 503, {
    ok: false,
    result_unknown: true,
    error: "服务停止，结果未确认，勿重发",
  });
}

/**
 * Minimal local Unix-socket control plane (`~/.megrez/control.sock`, mode `0600`)
 * for the headless `megrez` CLI (`status`, `bots`, `works`, `chat`, `stop`, `steer`, `new-part`).
 */
export class ControlService extends Service<ControlServiceConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["mizar", "team", "health", "megrezMemory", "federation", "agy"],
  };

  readonly socketPath: string | null;
  private server: http.Server | null = null;
  private readonly startedAtMs = Date.now();
  private readonly approvals = new ControlApprovals();
  private readonly activeStreams = new Set<Promise<void>>();
  private shuttingDown = false;
  private shutdownController = new AbortController();

  constructor(ctx: Context, config: ControlServiceConfig = {}) {
    super(ctx, "control", false);
    this.config = config;
    this.socketPath =
      config.socketPath === false
        ? null
        : config.socketPath
          ? path.resolve(expandHomePath(config.socketPath))
          : resolveDefaultControlSocketPath();
  }

  protected async start(): Promise<void> {
    if (!this.socketPath) return;
    this.shuttingDown = false;
    this.shutdownController = new AbortController();
    setMaxListeners(0, this.shutdownController.signal);
    const reporter = this.ctx.health?.claim("control", this.ctx);

    mkdirSync(path.dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) {
      if (await isSocketActive(this.socketPath)) {
        reporter?.error(`control socket already in use: ${this.socketPath}`);
        return;
      }
      try {
        unlinkSync(this.socketPath);
      } catch {
        // ignore race
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socketPath!, () => {
        server.off("error", reject);
        resolve();
      });
    });
    await chmod(this.socketPath, 0o600).catch(() => undefined);
    this.server = server;
    reporter?.ok(`unix://${this.socketPath}`);
  }

  private beginShutdown(): void {
    this.shuttingDown = true;
    this.shutdownController.abort();
  }

  protected async stop(): Promise<void> {
    this.beginShutdown();
    const server = this.server;
    this.server = null;
    if (server) {
      let gracefulDone = false;
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections?.();
      const active = Array.from(this.activeStreams);
      const streamsDone = Promise.allSettled(active).then(() => {
        server.closeIdleConnections?.();
      });
      const graceful = Promise.all([closed, streamsDone]).then(() => {
        gracefulDone = true;
      });
      await Promise.race([
        graceful,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        }),
      ]);
      if (!gracefulDone) {
        server.closeAllConnections?.();
        await Promise.race([
          closed,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 200);
            timer.unref?.();
          }),
        ]);
      }
      this.activeStreams.clear();
    }
    if (this.socketPath && existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const ctx = this.ctx;
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const pathname = url.split("?", 1)[0] ?? "/";
    const query = url.slice(pathname.length + 1);
    const route = `${method} ${pathname}`;
    const ok = (body: unknown) => sendJson(res, 200, body);
    const fail = (status: number, error: string) => sendJson(res, status, { ok: false, error });
    if (this.shuttingDown) {
      res.setHeader("connection", "close");
      return fail(503, "Service is shutting down");
    }
    try {
      switch (route) {
        case "POST /approval": {
          const body = await readJsonBody(req);
          const answered = this.approvals.answer(String(body.id ?? ""), body.allow === true);
          return answered ? ok({ ok: true }) : fail(404, "Approval expired or not found");
        }
        case "GET /status":
          return ok(await controlStatus(ctx, this.startedAtMs));
        case "GET /bots":
          return ok(await listControlBots(ctx));
        case "GET /works": {
          const id = new URLSearchParams(query).get("id")?.trim();
          if (id) {
            const work = ctx.team?.coordination.getWork(id) ?? null;
            if (!work) return fail(404, `Work not found: ${id}`);
            return ok({ ok: true, work });
          }
          return ok({ ok: true, works: ctx.team?.coordination.listAllOpenWorks() ?? [] });
        }
        case "POST /works": {
          const body = await readJsonBody(req);
          if (this.shuttingDown) {
            res.setHeader("connection", "close");
            return fail(503, "Service is shutting down");
          }
          const rawAction = typeof body.action === "string" ? body.action.trim() : "";
          if (rawAction !== "delegate" && rawAction !== "answer" && rawAction !== "cancel") {
            return fail(400, "action must be delegate, answer, or cancel");
          }
          const allowedFields =
            rawAction === "delegate"
              ? ["action", "from", "to", "goal", "roomId"]
              : rawAction === "answer"
                ? ["action", "from", "workId", "attemptId", "answer"]
                : ["action", "from", "workId", "attemptId", "reason"];
          const unknownFields = Object.keys(body).filter((key) => !allowedFields.includes(key));
          if (unknownFields.length > 0) {
            return fail(400, `Unsupported field(s): ${unknownFields.join(", ")}`);
          }
          const field = (key: string, required = false): string | undefined => {
            const value = body[key];
            if (value === undefined) {
              if (required) throw new Error(`${key} is required`);
              return undefined;
            }
            if (typeof value !== "string") throw new Error(`${key} must be a string`);
            const trimmed = value.trim();
            if (!trimmed) {
              if (required) throw new Error(`${key} is required`);
              return undefined;
            }
            return trimmed;
          };
          const from = field("from", true)!;
          let input: WorkCommand;
          if (rawAction === "delegate") {
            const roomId = body.roomId === undefined ? undefined : field("roomId", true)!;
            input = {
              action: "delegate",
              to: field("to", true)!,
              goal: field("goal", true)!,
              ...(roomId !== undefined ? { roomId } : {}),
            };
          } else if (rawAction === "answer") {
            input = {
              action: "answer",
              workId: field("workId", true)!,
              attemptId: field("attemptId", true)!,
              answer: field("answer", true)!,
            };
          } else {
            const reason = field("reason");
            input = {
              action: "cancel",
              workId: field("workId", true)!,
              attemptId: field("attemptId", true)!,
              ...(reason !== undefined ? { reason } : {}),
            };
          }
          const team = ctx.team;
          if (!team) return fail(404, "Team service disabled.");
          const work = await team.runWorkCommand(from, input);
          return ok({ ok: true, work });
        }
        case "GET /teams":
          return ok({ ok: true, teams: await collectTeams(ctx, () => resolveControlBot(ctx)) });
        case "GET /history":
          return ok(await controlHistory(ctx, new URLSearchParams(query)));
        case "GET /memory": {
          const memory = controlMemory(ctx, new URLSearchParams(query));
          if (!memory) return fail(404, "Memory service disabled.");
          return ok(memory);
        }
        case "GET /model":
        case "GET /effort":
        case "POST /model":
        case "POST /effort": {
          const body = method === "POST" ? await readJsonBody(req) : undefined;
          const bot = resolveControlBot(ctx, body ? body.bot : new URLSearchParams(query).get("bot"));
          return ok(await controlBotConfig(ctx, pathname, bot, body));
        }
        case "POST /stop":
        case "POST /steer":
        case "POST /followup":
        case "POST /new-part": {
          const body = await readJsonBody(req);
          const text = String(body.text ?? "").trim();
          if ((pathname === "/steer" || pathname === "/followup") && !text) return fail(400, "text is required");
          const bot = resolveControlBot(ctx, body.bot);
          const dmKey = `dm:${bot.id}`;
          if (pathname === "/new-part") {
            const key = typeof body.lifelineKey === "string" ? body.lifelineKey.trim() || dmKey : dmKey;
            if (ctx.lifeline.isBusy(key)) {
              return fail(409, `Lifeline "${key}" is currently busy. Stop the active turn first.`);
            }
            const next = await ctx.lifeline.startNewPart(key, {
              bot, isOwner: true, withHandoff: body.withHandoff === true, reason: "manual",
            });
            return ok({ ok: true, botId: bot.id, lifelineKey: key, ...next });
          }
          if (pathname === "/steer") {
            const result = await ctx.lifeline.steer(dmKey, text, { platform: "cli" });
            return ok({ ok: result.accepted === true, botId: bot.id, ...result });
          }
          const result = pathname === "/stop"
            ? await ctx.lifeline.stopTurn(dmKey, { clearQueue: Boolean(body.clearQueue) })
            : await ctx.lifeline.followup({ ...controlTurn(ctx, bot), input: text });
          return ok({ ok: true, botId: bot.id, ...result });
        }
        case "POST /guard/test": {
          const body = await readJsonBody(req);
          const result = await inspectGuard(ctx, String(body.text ?? "").trim());
          if (!result) return fail(404, "InputGuard not initialized.");
          return ok(result);
        }
        case "POST /federation/rpc": {
          if (!ctx.federation) return fail(404, "Federation service disabled.");
          const body = await readJsonBody(req);
          if (this.shuttingDown) {
            sendUnknownShutdown(res);
            return;
          }
          const rpcMethod = String(body.method ?? "").trim();
          if (!rpcMethod) return fail(400, "method is required");
          const params = body.params && typeof body.params === "object" ? body.params as Record<string, unknown> : {};
          const rpcPromise = ctx.federation.handleIncomingPeerRpc(rpcMethod, params);
          const signal = this.shutdownController.signal;
          let onAbort: (() => void) | null = null;
          const abortPromise = new Promise<{ shutdown: true }>((resolve) => {
            if (signal.aborted) {
              resolve({ shutdown: true });
              return;
            }
            onAbort = () => resolve({ shutdown: true });
            signal.addEventListener("abort", onAbort, { once: true });
          });
          const settled = rpcPromise.then(
            (result) => ({ shutdown: false as const, ok: true as const, result }),
            (error: unknown) => ({ shutdown: false as const, ok: false as const, error }),
          );
          let outcome:
            | { shutdown: true }
            | { shutdown: false; ok: true; result: unknown }
            | { shutdown: false; ok: false; error: unknown };
          try {
            outcome = await Promise.race([settled, abortPromise]);
          } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
          }
          if (outcome.shutdown) {
            sendUnknownShutdown(res);
            return;
          }
          if (!outcome.ok) throw outcome.error;
          return ok({ ok: true, result: outcome.result });
        }
        case "POST /shutdown":
          this.beginShutdown();
          res.setHeader("connection", "close");
          ok({ ok: true, shuttingDown: true });
          setImmediate(() => {
            if (this.config.onShutdown) void this.config.onShutdown();
            else void ctx.stop();
          });
          return;
        case "POST /chat":
        case "POST /resume": {
          const body = await readJsonBody(req);
          const stream = streamChat(
            ctx,
            res,
            body,
            pathname === "/resume",
            this.approvals,
            this.shutdownController.signal,
          );
          this.activeStreams.add(stream);
          try {
            await stream;
          } finally {
            this.activeStreams.delete(stream);
          }
          return;
        }
        default:
          return fail(404, `Unknown route ${route}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 400, { ok: false, error: msg });
      } else if (!res.writableEnded && !res.destroyed && res.writable) {
        try {
          res.write(`${JSON.stringify({ type: "error", message: msg })}\n`);
          res.end();
        } catch {
          // ignore broken socket
        }
      }
    }
  }
}
