import readline from "node:readline";

import {
  Bot,
  createMegrezApp,
  hostEngineStatus,
  h,
  loadMegrezConfig,
  MEGREZ_TURN_SINK,
  resolveSessionsDirOption,
  type Fragment,
  type Session,
  type StreamCapableBot,
  type TurnSink,
  type Universal,
} from "@megrez/core";
import type { Context, Plugin } from "cordis";

import {
  extractInlineImages,
  formatImageBadge,
  loadLocalImageAttachment,
  MAX_CLI_IMAGES_PER_TURN,
  readClipboardImage,
  type CliImageAttachment,
} from "../images.js";
import { confirmOnce } from "../approval.js";
import { requestUnixJson, streamUnixChat } from "../ipc.js";
import { ansi, CliTurnRenderer, runWithEscInterrupt } from "../ui.js";
import type { CliFlags } from "./daemon.js";
import {
  parseHistoryArg,
  parseMemoryArg,
  renderHistoryView,
  renderMemorySnapshot,
  runBots,
  runEffort,
  runHistory,
  runMemory,
  runModel,
  runStatus,
  runTeams,
  runWorks,
} from "./inspect.js";

const CHANNEL_TYPE_DIRECT = 1 as Universal.Channel.Type;

function steerFailureMessage(reason?: string): string {
  const code = reason ?? "unknown";
  switch (code) {
    case "idle":
      return `No active turn is running (reason: ${code}).`;
    case "unsupported":
      return `This session does not support steering (reason: ${code}).`;
    case "attachments":
      return `This session does not support steering with attachments (reason: ${code}).`;
    case "in_progress":
      return `Steering is already in progress (reason: ${code}).`;
    case "rejected":
      return `Steering was rejected (reason: ${code}).`;
    case "injection_failed":
      return `Steer result unknown (reason: ${code}): 结果未知，勿重复发送。`;
    default:
      return `Steering failed (reason: ${code}).`;
  }
}

// ── Standalone CliBot (used when no daemon is running or `--mock` / `--standalone`) ──

export class CliBot extends Bot<any, Record<string, never>> implements StreamCapableBot {
  private pendingResolve: (() => void) | null = null;

  constructor(ctx: Context) {
    super(ctx, {}, "cli");
    this.platform = "cli";
    this.selfId = "megrez-cli";
    this.user = { id: "megrez-cli", name: "Megrez" };
    this.online();
  }

  [MEGREZ_TURN_SINK](_session: Session): TurnSink {
    const renderer = new CliTurnRenderer();
    renderer.onTurnStart();
    return {
      requestApproval: confirmOnce,
      onStepStart: (ev) => renderer.onStepStart(ev.step),
      onReasoningDelta: (delta) => renderer.onReasoningDelta(delta),
      onTextDelta: (delta) => renderer.onTextDelta(delta),
      onToolCall: (ev) => renderer.onToolCall(ev),
      onToolUpdate: (ev) =>
        renderer.onToolUpdate({
          callId: ev.toolCallId,
          name: ev.name,
          preview: ev.preview,
        }),
      onToolResult: (ev) =>
        renderer.onToolResult({
          callId: ev.toolCallId,
          name: ev.name,
          isError: ev.isError,
          blocked: ev.blocked,
          content: ev.content,
        }),
      onTurnNotice: (ev) => renderer.onTurnNotice(ev),
      onRetry: (ev) => renderer.onRetry(ev),
      onSteerApplied: (ev) => renderer.onSteerApplied(ev),
      onHandoffStart: (ev) => renderer.onHandoffStart(ev.trigger),
      onHandoffEnd: (ev) => renderer.onHandoffEnd(ev),
      onJobStarted: (ev) => renderer.onJobStarted(ev.job),
      onJobFinished: (ev) => renderer.onJobFinished(ev.job),
      onError: (msg) => renderer.onError(msg),
      finish: (finalText) => {
        renderer.finish(finalText);
        this.pendingResolve?.();
        this.pendingResolve = null;
        return true;
      },
      abort: (reason) => {
        renderer.abort(reason);
        this.pendingResolve?.();
        this.pendingResolve = null;
      },
    };
  }

  override async sendMessage(
    _channelId: string,
    content: Fragment,
  ): Promise<string[]> {
    const elements = h.normalize(content);
    const rendered = elements
      .map((el) => {
        if (el.type === "text") return String(el.attrs?.content ?? "");
        if (el.type === "img" || el.type === "image") return "[image]";
        if (el.type === "video") return "[video]";
        return el.toString();
      })
      .join("");
    if (rendered.trim()) {
      process.stdout.write(`${rendered}\n`);
    }
    this.pendingResolve?.();
    this.pendingResolve = null;
    return [];
  }

  async sendUserLine(line: string, images?: CliImageAttachment[]): Promise<void> {
    const elements = [
      ...(images ?? []).map((img) =>
        h.image(`data:${img.mediaType};base64,${img.data}`),
      ),
      ...(line ? [h.text(line)] : []),
    ];
    const session = this.session({
      type: "message",
      timestamp: Date.now(),
      channel: { id: "cli:local", type: CHANNEL_TYPE_DIRECT },
      user: { id: "local", name: "User" },
      message: {
        id: String(Date.now()),
        elements,
        content: line,
      },
    });
    const done = new Promise<void>((resolve) => {
      this.pendingResolve = resolve;
    });
    this.dispatch(session);
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 300_000);
        timer.unref?.();
      }),
    ]);
  }
}


export async function runAttachedChat(
  socketPath: string,
  botRef?: string,
): Promise<void> {
  const label = botRef ?? "default";
  console.log(
    `Attached to running Megrez gateway (bot=${label}, socket=${socketPath}). Type /bots, /teams, /history, /memory, /model, /effort, /clear, /resume, /status, /paste, /stop, or /exit (Esc pauses active turn; paste image paths directly).`,
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${botRef ?? "chief"}> `,
  });
  if (process.stdin.isTTY) rl.prompt();

  let stagedImages: CliImageAttachment[] = [];

  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) {
        if (process.stdin.isTTY) rl.prompt();
        continue;
      }
      if (line === "/exit" || line === "/quit") break;

      if (line === "/status") {
        await runStatus();
      } else if (line === "/bots" || line === "/bot") {
        await runBots();
      } else if (line === "/teams" || line.startsWith("/teams ")) {
        const rest = line.slice("/teams".length).trim();
        await runTeams(rest ? rest.split(/\s+/) : [], botRef);
      } else if (line === "/works") {
        await runWorks();
      } else if (line === "/memory" || line.startsWith("/memory ")) {
        const arg = line.slice("/memory".length).trim();
        await runMemory(parseMemoryArg(arg, botRef));
      } else if (line === "/history" || line.startsWith("/history ")) {
        const arg = line.slice("/history".length).trim();
        await runHistory(parseHistoryArg(arg, botRef));
      } else if (line === "/model" || line.startsWith("/model ")) {
        const arg = line.slice("/model".length).trim();
        await runModel(botRef, arg || undefined);
      } else if (line === "/effort" || line.startsWith("/effort ")) {
        const arg = line.slice("/effort".length).trim();
        await runEffort(botRef, arg || undefined);
      } else if (line === "/clear-images") {
        stagedImages = [];
        console.log("Cleared staged images.");
      } else if (line === "/paste" || line.startsWith("/paste ")) {
        const extraText = line.slice("/paste".length).trim();
        const clip = readClipboardImage();
        if (!clip) {
          console.log(
            "No image found in clipboard (requires wl-paste / xclip / pngpaste, or paste the image file path directly).",
          );
        } else if (!extraText) {
          stagedImages.push(clip);
          console.log(
            `${formatImageBadge(stagedImages, "Staged ")} — type your question and press Enter (or /clear-images)`,
          );
        } else {
          const allImages = [...stagedImages, clip].slice(
            0,
            MAX_CLI_IMAGES_PER_TURN,
          );
          stagedImages = [];
          console.log(formatImageBadge(allImages));
          const ac = new AbortController();
          await runWithEscInterrupt(
            rl,
            () => ac.abort(),
            () =>
              streamUnixChat(socketPath, {
                ...(botRef ? { bot: botRef } : {}),
                input: extraText,
                images: allImages.map(({ mediaType, data }) => ({
                  mediaType,
                  data,
                })),
                signal: ac.signal,
              }),
          );
        }
      } else if (line.startsWith("/attach ")) {
        const targetPath = line.slice("/attach ".length).trim();
        const img = loadLocalImageAttachment(targetPath);
        if (!img) {
          console.log(`Could not load image from: ${targetPath}`);
        } else {
          stagedImages.push(img);
          console.log(
            `${formatImageBadge(stagedImages, "Staged ")} — type your question and press Enter (or /clear-images)`,
          );
        }
      } else if (line === "/stop" || line === "/cancel") {
        const { data } = await requestUnixJson<{ cancelled?: boolean }>(
          socketPath,
          "POST",
          "/stop",
          { ...(botRef ? { bot: botRef } : {}) },
        );
        console.log(data.cancelled ? "Stopped active turn." : "Nothing is running.");
      } else if (line === "/clear" || line === "/new-part" || line === "/new" || line === "/handoff") {
        const withHandoff = line === "/handoff";
        const { data } = await requestUnixJson<{
          ok?: boolean;
          partNumber?: number;
          error?: string;
        }>(socketPath, "POST", "/new-part", { withHandoff, ...(botRef ? { bot: botRef } : {}) });
        console.log(
          data.ok
            ? withHandoff ? `Started Part ${data.partNumber} with handoff.` : `Context cleared — started clean Part ${data.partNumber} (archive & long-term memory preserved).`
            : `Error: ${data.error ?? "failed"}`,
        );
      } else if (line === "/resume") {
        const ac = new AbortController();
        await runWithEscInterrupt(
          rl,
          () => ac.abort(),
          () =>
            streamUnixChat(socketPath, {
              ...(botRef ? { bot: botRef } : {}),
              resume: true,
              signal: ac.signal,
            }),
        );
      } else if (line.startsWith("/steer ")) {
        const text = line.slice("/steer ".length).trim();
        const { data } = await requestUnixJson<{
          ok?: boolean;
          accepted?: boolean;
          reason?: string;
          messageId?: string;
          error?: string;
        }>(socketPath, "POST", "/steer", {
          ...(botRef ? { bot: botRef } : {}),
          text,
        });
        if (data.accepted === true) {
          console.log(
            `Steered message into active turn${data.messageId ? ` (#${data.messageId.slice(0, 8)})` : ""}.`,
          );
        } else if (data.ok === false && !data.reason) {
          console.log(`Error: ${data.error ?? "Failed to steer"}`);
        } else {
          const reason = data.reason ?? "unknown";
          console.log(`Steer failed (reason=${reason}): ${steerFailureMessage(reason)}`);
        }
      } else {
        const extracted = extractInlineImages(line);
        const allImages = [...stagedImages, ...extracted.images].slice(
          0,
          MAX_CLI_IMAGES_PER_TURN,
        );
        stagedImages = [];
        if (allImages.length > 0) {
          console.log(formatImageBadge(allImages));
        }
        const ac = new AbortController();
        await runWithEscInterrupt(
          rl,
          () => ac.abort(),
          () =>
            streamUnixChat(socketPath, {
              ...(botRef ? { bot: botRef } : {}),
              input: extracted.text || "请查看附带的图片。",
              ...(allImages.length > 0
                ? {
                    images: allImages.map(({ mediaType, data }) => ({
                      mediaType,
                      data,
                    })),
                  }
                : {}),
              signal: ac.signal,
            }),
        );
      }

      if (process.stdin.isTTY) rl.prompt();
    }
  } finally {
    rl.close();
  }
}

export async function runStandaloneChat(flags: CliFlags): Promise<void> {
  const { config, workspace, configDir } = await loadMegrezConfig(flags.workspace);
  let cliBot!: CliBot;

  const extraPlugins: Array<{
    plugin: Plugin.Object<Context, any>;
    config?: unknown;
  }> = [
    {
      plugin: {
        name: "cli-adapter",
        apply(ctx: Context) {
          cliBot = new CliBot(ctx);
          ctx.effect(() => () => {
            void cliBot.dispose();
          });
        },
      },
    },
  ];

  const app = await createMegrezApp({
    config,
    workspace,
    configDir,
    sessionsDir: resolveSessionsDirOption(flags.sessionsDir ?? config.sessionsDir),
    toolsMode: flags.toolsMode ?? config.toolsMode ?? "coding",
    isolated: flags.isolated ?? config.isolated ?? false,
    mock: flags.mock,
    controlSocket: false,
    extraPlugins,
  });

  await app.start();
  const { provider, model, mock } = hostEngineStatus(app.ctx);
  console.log(
    `Megrez CLI ready (standalone permanent lifeline, provider=${provider}, model=${model}, mock=${mock}). Type /bot, /memory, /effort, /status, /paste, /new-part, /model, or /exit (Esc pauses active turn).`,
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "> ",
  });
  if (process.stdin.isTTY) rl.prompt();

  let stagedImages: CliImageAttachment[] = [];

  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) {
        if (process.stdin.isTTY) rl.prompt();
        continue;
      }
      if (line === "/exit" || line === "/quit") break;
      try {
        if (line === "/memory" || line.startsWith("/memory ")) {
          const arg = line.slice("/memory".length).trim();
          const parsed = parseMemoryArg(arg);
          const bot = parsed.botRef
            ? app.ctx.team?.findBotByRef(parsed.botRef)
            : app.ctx.team?.getDefaultBot();
          const snap = app.ctx.megrezMemory.inspectMemory({
            botId:
              parsed.includeAll ||
              (parsed.scopeFilter && parsed.scopeFilter !== "bot")
                ? undefined
                : bot?.id ?? "chief",
            scopeFilter: parsed.scopeFilter,
            includeAll: parsed.includeAll,
          });
          renderMemorySnapshot({
            botId: bot?.id ?? "chief",
            botName: bot?.name ?? "Chief",
            scopeFilter: parsed.scopeFilter ?? null,
            includeAll: parsed.includeAll,
            ...snap,
          });
        } else if (line === "/history" || line.startsWith("/history ")) {
          const arg = line.slice("/history".length).trim();
          const parsed = parseHistoryArg(arg);
          const bot = parsed.botRef
            ? app.ctx.team?.findBotByRef(parsed.botRef)
            : app.ctx.team?.getDefaultBot();
          const dmKey = `dm:${bot?.id ?? "chief"}`;
          const hist = await app.ctx.lifeline.getFullHistory(dmKey, {
            all: parsed.all,
            partNumber: parsed.partNumber,
            limit: parsed.limit,
          });
          renderHistoryView({
            botId: bot?.id ?? "chief",
            botName: bot?.name ?? "Chief",
            all: parsed.all,
            requestedPart: parsed.partNumber ?? null,
            ...hist,
          });
        } else if (line === "/clear-images") {
          stagedImages = [];
          console.log("Cleared staged images.");
        } else if (line === "/paste" || line.startsWith("/paste ")) {
          const extraText = line.slice("/paste".length).trim();
          const clip = readClipboardImage();
          if (!clip) {
            console.log(
              "No image found in clipboard (requires wl-paste / xclip / pngpaste, or paste the image file path directly).",
            );
          } else if (!extraText) {
            stagedImages.push(clip);
            console.log(
              `${formatImageBadge(stagedImages, "Staged ")} — type your question and press Enter (or /clear-images)`,
            );
          } else {
            const allImages = [...stagedImages, clip].slice(
              0,
              MAX_CLI_IMAGES_PER_TURN,
            );
            stagedImages = [];
            console.log(formatImageBadge(allImages));
            await cliBot.sendUserLine(extraText, allImages);
          }
        } else if (line.startsWith("/attach ")) {
          const targetPath = line.slice("/attach ".length).trim();
          const img = loadLocalImageAttachment(targetPath);
          if (!img) {
            console.log(`Could not load image from: ${targetPath}`);
          } else {
            stagedImages.push(img);
            console.log(
              `${formatImageBadge(stagedImages, "Staged ")} — type your question and press Enter (or /clear-images)`,
            );
          }
        } else {
          const extracted = extractInlineImages(line);
          const allImages = [...stagedImages, ...extracted.images].slice(
            0,
            MAX_CLI_IMAGES_PER_TURN,
          );
          stagedImages = [];
          if (allImages.length > 0) {
            console.log(formatImageBadge(allImages));
          }
          const defaultBotId = app.ctx.team?.getDefaultBot().id ?? "chief";
          await runWithEscInterrupt(
            rl,
            async () => {
              process.stdout.write(`\n${ansi.dim}○ Paused (Esc)${ansi.reset}\n`);
              await app.ctx.lifeline.stopTurn(`dm:${defaultBotId}`);
            },
            () =>
              cliBot.sendUserLine(
                extracted.text || (allImages.length > 0 ? "请查看附带的图片。" : line),
                allImages,
              ),
          );
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
      if (process.stdin.isTTY) rl.prompt();
    }
  } finally {
    rl.close();
    await app.stop();
  }
}

