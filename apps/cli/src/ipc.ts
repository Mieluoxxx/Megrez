import { existsSync } from "node:fs";
import http from "node:http";

import type { ImageAttachment } from "@mizar/sdk";
import { resolveDefaultControlSocketPath } from "@megrez/core";

import { canApprove, confirmOnce } from "./approval.js";
import { CliTurnRenderer } from "./ui.js";

// ── Local Unix-Socket Client (talks to running `pnpm gateway` daemon) ──

export function requestUnixJson<T = Record<string, unknown>>(
  socketPath: string,
  method: "GET" | "POST",
  pathname: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; data: T }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        socketPath,
        method,
        path: pathname,
        headers: payload
          ? {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              status: res.statusCode ?? 500,
              data: (raw ? JSON.parse(raw) : {}) as T,
            });
          } catch (err) {
            reject(
              new Error(
                `Invalid daemon response: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function streamUnixChat(
  socketPath: string,
  opts: {
    bot?: string;
    input?: string;
    resume?: boolean;
    images?: ImageAttachment[];
    signal?: AbortSignal;
  },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const renderer = new CliTurnRenderer();
    renderer.onTurnStart();
    let settled = false;
    let interrupted = false;
    let approval: { id: string; abort: AbortController } | undefined;
    let forceCloseTimer: NodeJS.Timeout | null = null;

    const finishOnce = () => {
      if (settled) return;
      settled = true;
      approval?.abort.abort();
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve();
    };

    const payload = JSON.stringify({
      interactiveApproval: canApprove(),
      ...(opts.bot ? { bot: opts.bot } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.images?.length ? { images: opts.images } : {}),
    });
    const req = http.request(
      {
        socketPath,
        method: "POST",
        path: opts.resume ? "/resume" : "/chat",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let buf = "";
        let finished = false;
        const handleLine = (line: string) => {
          if (!line.trim() || interrupted) return;
          try {
            const ev = JSON.parse(line) as {
              type?: string;
              id?: string;
              ok?: boolean;
              error?: string;
              step?: number;
              text?: string;
              callId?: string;
              name?: string;
              arguments?: string;
              preview?: string;
              isError?: boolean;
              blocked?: boolean;
              content?: string;
              message?: string;
              trigger?: string;
              outcome?: string;
              tokensBefore?: number;
              tokensAfter?: number;
              title?: string | null;
              jobId?: string;
              label?: string;
              status?: string;
              exitCode?: number | null;
              severity?: string;
              attempt?: number;
              maxAttempts?: number;
              delayMs?: number;
              reason?: string;
              canResume?: boolean;
            };
            if (ev.type === "approval" && ev.id && ev.reason) {
              const id = ev.id;
              const abort = new AbortController();
              approval?.abort.abort();
              approval = { id, abort };
              void confirmOnce(ev.reason, abort.signal).then(async (allow) => {
                if (abort.signal.aborted || interrupted || settled) return;
                const reply = await requestUnixJson(socketPath, "POST", "/approval", { id, allow });
                if (reply.status !== 200) renderer.onError("Approval expired");
              }).catch((err) => renderer.onError(String(err)));
            } else if (ev.type === "approval_closed" && ev.id === approval?.id) {
              approval?.abort.abort();
              approval = undefined;
            } else if (ev.ok === false && ev.error) {
              renderer.onError(ev.error);
            } else if (ev.type === "step_start") {
              renderer.onStepStart(ev.step);
            } else if (ev.type === "reasoning_delta" && ev.text) {
              renderer.onReasoningDelta(ev.text);
            } else if (ev.type === "delta" && ev.text) {
              renderer.onTextDelta(ev.text);
            } else if (ev.type === "tool_call" && ev.name) {
              renderer.onToolCall({
                callId: ev.callId,
                name: ev.name,
                arguments: ev.arguments,
              });
            } else if (ev.type === "tool_update" && ev.name) {
              renderer.onToolUpdate({
                callId: ev.callId,
                name: ev.name,
                preview: ev.preview,
              });
            } else if (ev.type === "tool_result" && ev.name) {
              renderer.onToolResult({
                callId: ev.callId,
                name: ev.name,
                isError: ev.isError,
                blocked: ev.blocked,
                content: ev.content,
              });
            } else if (ev.type === "turn_notice") {
              renderer.onTurnNotice({ severity: ev.severity, text: ev.text });
            } else if (ev.type === "retry") {
              renderer.onRetry({
                attempt: ev.attempt,
                maxAttempts: ev.maxAttempts,
                delayMs: ev.delayMs,
                reason: ev.reason,
              });
            } else if (ev.type === "steer_applied") {
              renderer.onSteerApplied({ text: ev.text });
            } else if (ev.type === "handoff_start") {
              renderer.onHandoffStart(ev.trigger);
            } else if (ev.type === "handoff_end") {
              renderer.onHandoffEnd({
                outcome: ev.outcome,
                tokensBefore: ev.tokensBefore,
                tokensAfter: ev.tokensAfter,
                title: ev.title,
              });
            } else if (ev.type === "job_started") {
              renderer.onJobStarted({ id: ev.jobId, label: ev.label });
            } else if (ev.type === "job_finished") {
              renderer.onJobFinished({
                id: ev.jobId,
                label: ev.label,
                status: ev.status,
                exitCode: ev.exitCode,
              });
            } else if (ev.type === "error" && ev.message) {
              renderer.onError(ev.message);
            } else if (ev.type === "done") {
              finished = true;
              renderer.finish(ev.text);
            } else if (ev.type === "end" && ev.canResume) {
              renderer.finish(undefined, { canResume: true });
            }
          } catch {
            // ignore malformed line
          }
        };

        res.once("close", () => approval?.abort.abort());
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let idx = buf.indexOf("\n");
          while (idx !== -1) {
            handleLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            idx = buf.indexOf("\n");
          }
        });
        res.on("end", () => {
          if (buf.trim()) handleLine(buf);
          if (!finished && !interrupted) renderer.finish();
          finishOnce();
        });
      },
    );

    const onAbort = () => {
      if (interrupted || settled) return;
      interrupted = true;
      approval?.abort.abort();
      renderer.abort("Paused (Esc)");
      void requestUnixJson(socketPath, "POST", "/stop", {
        ...(opts.bot ? { bot: opts.bot } : {}),
      }).catch(() => undefined);
      forceCloseTimer = setTimeout(() => {
        req.destroy();
        finishOnce();
      }, 1200);
      forceCloseTimer.unref?.();
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    req.on("error", (err) => {
      if (interrupted) {
        finishOnce();
        return;
      }
      renderer.dispose();
      opts.signal?.removeEventListener("abort", onAbort);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.write(payload);
    req.end();
  });
}


export async function isDaemonAlive(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  try {
    const res = await requestUnixJson(socketPath, "GET", "/status");
    return res.status === 200;
  } catch {
    return false;
  }
}

const USE_COLOR = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

export async function requireDaemonSocket(): Promise<string> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    console.error(
      `Megrez gateway is not running (no active socket at ${socketPath}). Start it with \`pnpm cli start -d\` or \`pnpm gateway\`.`,
    );
    process.exit(1);
  }
  return socketPath;
}

