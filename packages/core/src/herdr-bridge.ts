import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import type { HistoryMessage, ImageAttachment } from "@mizar/sdk";
import type { Context } from "cordis";

import { expandHomePath, resolveMegrezHome, type MegrezBotConfig } from "./config.js";
import {
  isDelegationOrTeamMessageText,
  isSystemReminderText,
  stripLeadingSilentContextBlocks,
  unwrapSystemReminder,
  VISIBLE_REMINDER_NOTICE_SOURCES,
} from "./delegation.js";
import {
  collectPrivateIPv4s,
  DEFAULT_HERDR_BRIDGE_PORT,
  ensureMegrezApiToken,
  type FederatedRoomMessage,
  type FederatedRoomRecord,
} from "./federation.js";
import { Logger, Service } from "./runtime.js";
import { dispatchBotRpc } from "./herdr/bots.js";
import { dispatchConfigRpc, listCapabilities, sessionConfig } from "./herdr/config.js";
import { hostInfo } from "./herdr/host.js";
import { dispatchMailboxRpc, dispatchWorkingStateRpc } from "./herdr/mailbox.js";
import { dispatchMemoryRpc } from "./herdr/memory.js";
import { buildRoomSnapshot, dispatchRoomRpc, dispatchRoomSession } from "./herdr/rooms.js";
import { dispatchScheduleRpc } from "./herdr/schedules.js";
import { submitTurn } from "./herdr/turns.js";
import { roomMessageEvent } from "./rooms/events.js";
import type { TurnObserver } from "./turn-sink.js";

const logger = new Logger("megrez:herdr-bridge");

export interface HerdrBridgeConfig {
  /** Stable host identifier (defaults to `config.herdr.hostId` or hostname) */
  hostId?: string;
  /** Bind host for TCP NDJSON JSON-RPC server (default: "0.0.0.0") */
  bindHost?: string;
  /** Fixed TCP port (default: 7878); set `0` or `false` to disable */
  port?: number | false;
  /** Override Megrez home directory (defaults to `~/.megrez`) */
  homeDir?: string;
}

interface ConnectedClient {
  socket: net.Socket;
  authed: boolean;
  botId: string | null;
  roomId: string | null;
  /** Optional explicit session key when subscribed to an isolated `task:*` session. */
  sessionKey?: string | null;
}

function tokenEquals(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isShellTool(name: string): boolean {
  const k = name.trim().toLowerCase();
  return k === "bash" || k === "run_command" || k === "shell" || k === "exec" || k === "terminal";
}

function trimToolContent(content: string, name = "", limit = 4_000): string {
  if (content.length <= limit) return content;
  const kb = (Buffer.byteLength(content, "utf8") / 1024).toFixed(1);
  if (isShellTool(name)) {
    let tail = content.slice(content.length - limit);
    const nl = tail.indexOf("\n");
    if (nl > 0 && nl < 240) tail = tail.slice(nl + 1);
    return `… [truncated ${kb} KB, showing tail]\n${tail}`;
  }
  return `${content.slice(0, limit)}\n… [truncated ${kb} KB]`;
}

function stripChannelHeader(text: string): string {
  return text.replace(/^\[via\s+[^\]]+\]\s*/i, "");
}

function parseToolArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore invalid/partial JSON
      }
    }
  }
  return {};
}

function compactTurnNoticeText(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+$/g, ""))
    .filter((l) => l.trim().length > 0);
  const clippedLines = lines.slice(0, 12).join("\n");
  return clippedLines.length > 600 ? `${clippedLines.slice(0, 600)}…` : clippedLines;
}

function buildToolMeta(name: string, rawArgs: unknown): Record<string, unknown> {
  const args = parseToolArgsObject(rawArgs);
  const meta: Record<string, unknown> = { kind: name };
  if (typeof args.command === "string" && args.command) meta.command = args.command;
  if (typeof args.code === "string" && args.code) meta.code = args.code;
  if (typeof args.path === "string" && args.path) meta.path = args.path;
  else if (typeof args.file_path === "string" && args.file_path) meta.path = args.file_path;
  if (typeof args.pattern === "string" && args.pattern) meta.pattern = args.pattern;
  if (typeof args.query === "string" && args.query) meta.query = args.query;
  return meta;
}

export function mapMizarHistoryToUiEvents(
  messages: HistoryMessage[],
  segmentId: string,
): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  const toolCallById = new Map<string, { name: string; args: unknown }>();

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const seq = typeof msg.seq === "number" ? msg.seq : 0;
    const ts = typeof msg.ts === "number" ? msg.ts : Date.now();
    const role = String(msg.role ?? "");
    const source = typeof msg.source === "string" ? msg.source : null;
    const meta =
      msg.metadata && typeof msg.metadata === "object"
        ? (msg.metadata as Record<string, unknown>)
        : null;

    if (source && source !== "user" && role === "user") {
      if (source === "handoff") {
        const summary = typeof msg.content === "string" ? msg.content : "";
        if (summary.trim()) {
          events.push({
            seq,
            segment_id: segmentId,
            ts,
            kind: "compaction",
            payload: { type: "compaction", summary, title: "Handoff" },
          });
        }
      } else if (VISIBLE_REMINDER_NOTICE_SOURCES.has(source)) {
        const raw = typeof msg.content === "string" ? msg.content : "";
        const stripped = stripLeadingSilentContextBlocks(raw) || raw;
        const cleanText = compactTurnNoticeText(
          unwrapSystemReminder(stripChannelHeader(stripped)),
        );
        if (cleanText) {
          events.push({
            seq,
            segment_id: segmentId,
            ts,
            kind: "turn-notice",
            payload: {
              type: "turn-notice",
              detail: {
                severity: "info",
                origin:
                  typeof meta?.origin === "string" && meta.origin
                    ? meta.origin
                    : "peer",
                text: cleanText,
              },
            },
          });
        }
      }
      continue;
    }

    if (role === "user") {
      let text = typeof msg.content === "string" ? msg.content : "";
      if (!text && Array.isArray(msg.blocks)) {
        text = msg.blocks
          .map((b) => (b && typeof b === "object" && (b as Record<string, unknown>).type === "text" ? String((b as Record<string, unknown>).text ?? "") : ""))
          .filter(Boolean)
          .join("\n");
      }
      const trimmed = text.trim();
      if (trimmed.startsWith("<environment_context>") && trimmed.endsWith("</environment_context>")) {
        continue;
      }
      const images = Array.isArray(msg.images) ? msg.images : [];
      if (!trimmed && images.length === 0) continue;

      const strippedSilent = stripLeadingSilentContextBlocks(text);
      if (!strippedSilent && images.length === 0) continue;
      const effectiveText = strippedSilent || trimmed;
      if (effectiveText.includes("<available_skills>")) continue;

      const origin = typeof meta?.origin === "string" ? meta.origin : "";
      const isSystemReminder =
        meta?.kind === "system-reminder" || isSystemReminderText(effectiveText);
      const isDelegationText = isDelegationOrTeamMessageText(effectiveText);
      const isSyntheticOrigin =
        isSystemReminder ||
        isDelegationText ||
        origin === "schedule" ||
        origin === "peer" ||
        origin === "team" ||
        origin === "system" ||
        origin === "verify" ||
        effectiveText.startsWith("<routine-run");
      if (isSyntheticOrigin) {
        const cleanText = compactTurnNoticeText(
          unwrapSystemReminder(stripChannelHeader(effectiveText)),
        );
        if (!cleanText) continue;
        events.push({
          seq,
          segment_id: segmentId,
          ts,
          kind: "turn-notice",
          payload: {
            type: "turn-notice",
            detail: {
              severity: "info",
              origin:
                origin ||
                (isSystemReminder || isDelegationText
                  ? "peer"
                  : effectiveText.startsWith("<routine-run")
                    ? "schedule"
                    : "system"),
              text: cleanText,
            },
          },
        });
        continue;
      }
      events.push({
        seq,
        segment_id: segmentId,
        ts,
        kind: "user",
        payload: { type: "user", text: stripChannelHeader(effectiveText), images },
      });
      continue;
    }

    if (role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (Array.isArray(msg.blocks)) {
        for (const raw of msg.blocks) {
          if (!raw || typeof raw !== "object") continue;
          const b = raw as Record<string, unknown>;
          const bType = String(b.type ?? "");
          if ((bType === "reasoning" || bType === "thinking") && typeof b.text === "string" && b.text.trim()) {
            blocks.push({ type: "reasoning", text: b.text });
          } else if (bType === "text" && typeof b.text === "string" && b.text.trim()) {
            blocks.push({ type: "text", text: b.text });
          } else if (
            (bType === "tool-call" || bType === "tool_use" || bType === "toolCall") &&
            typeof b.name === "string"
          ) {
            const id = String(b.id ?? b.call_id ?? b.callId ?? "");
            const args = b.arguments ?? b.input;
            if (id) toolCallById.set(id, { name: b.name, args });
            blocks.push({ type: "tool-call", id, name: b.name, arguments: args });
          }
        }
      } else if (typeof msg.content === "string" && msg.content.trim()) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (blocks.length > 0) {
        events.push({
          seq,
          segment_id: segmentId,
          ts,
          kind: "assistant",
          payload: { type: "assistant", blocks },
        });
      }
      continue;
    }

    if (role === "tool" || role === "toolResult" || role === "tool-result") {
      const rec = msg as Record<string, unknown>;
      const callId = String(msg.toolCallId ?? rec.tool_call_id ?? `tr-${seq}`);
      const matched = toolCallById.get(callId);
      const name = String(rec.name ?? matched?.name ?? source ?? "tool");
      const rawContent =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.blocks)
            ? msg.blocks
                .map((b) => (b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string" ? String((b as Record<string, unknown>).text) : ""))
                .filter(Boolean)
                .join("\n")
            : "";
      events.push({
        seq,
        segment_id: segmentId,
        ts,
        kind: "tool-result",
        payload: {
          type: "tool-result",
          tool_call_id: callId,
          name,
          content: trimToolContent(rawContent, name, 4_000),
          is_error: Boolean(msg.is_error ?? rec.isError),
          meta: buildToolMeta(name, matched?.args),
        },
      });
    }
  }

  return events;
}

function stripIndexedToolStubs(text: string): string {
  // ChatIndexStore flattens tool calls as `[tool:<name>] {...}` for FTS search; never render those stubs as prose.
  return text
    .split("\n")
    .filter((line) => !/^\[tool:[^\]]+\]\s*/.test(line.trim()))
    .join("\n")
    .trim();
}

export function mapLifelineRowsToUiEvents(
  rows: Array<{ partNumber: number; seq: number; ts: number; role: string; source: string | null; content: string }>,
  segmentId: string,
): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    if (r.source && r.source !== "user" && r.role === "user") {
      if (r.source === "handoff") {
        events.push({
          seq: r.seq,
          segment_id: segmentId,
          kind: "compaction",
          payload: { type: "compaction", summary: r.content, title: `Part ${r.partNumber}` },
        });
      } else if (VISIBLE_REMINDER_NOTICE_SOURCES.has(r.source)) {
        const stripped = stripLeadingSilentContextBlocks(r.content) || r.content;
        const cleanText = compactTurnNoticeText(
          unwrapSystemReminder(stripChannelHeader(stripped)),
        );
        if (cleanText) {
          events.push({
            seq: r.seq,
            segment_id: segmentId,
            kind: "turn-notice",
            payload: {
              type: "turn-notice",
              detail: {
                severity: "info",
                origin: "peer",
                text: cleanText,
              },
            },
          });
        }
      }
      continue;
    }
    if (r.role === "user") {
      const effectiveText = stripLeadingSilentContextBlocks(r.content);
      if (!effectiveText || effectiveText.includes("<available_skills>")) continue;
      const isReminder =
        isSystemReminderText(effectiveText) ||
        isDelegationOrTeamMessageText(effectiveText) ||
        effectiveText.startsWith("<routine-run");
      if (isReminder) {
        const cleanText = compactTurnNoticeText(
          unwrapSystemReminder(stripChannelHeader(effectiveText)),
        );
        if (cleanText) {
          events.push({
            seq: r.seq,
            segment_id: segmentId,
            kind: "turn-notice",
            payload: {
              type: "turn-notice",
              detail: {
                severity: "info",
                origin: effectiveText.startsWith("<routine-run") ? "schedule" : "peer",
                text: cleanText,
              },
            },
          });
        }
        continue;
      }
      events.push({
        seq: r.seq,
        segment_id: segmentId,
        kind: "user",
        payload: { type: "user", text: stripChannelHeader(effectiveText), images: [] },
      });
    } else if (r.role === "assistant") {
      const cleaned = stripIndexedToolStubs(r.content);
      if (!cleaned) continue;
      events.push({
        seq: r.seq,
        segment_id: segmentId,
        kind: "assistant",
        payload: { type: "assistant", blocks: [{ type: "text", text: cleaned }] },
      });
    } else if (r.role === "tool" || r.role === "toolResult") {
      events.push({
        seq: r.seq,
        segment_id: segmentId,
        kind: "tool-result",
        payload: {
          type: "tool-result",
          tool_call_id: `tr-${r.seq}`,
          name: r.source || "tool",
          content: trimToolContent(r.content, r.source || "tool", 2_500),
          is_error: false,
          meta: { kind: r.source || "tool" },
        },
      });
    }
  }
  return events;
}

function paginateUiEvents(
  events: Array<Record<string, unknown>>,
  limit: number,
  cursor?: number | null,
): { events: Array<Record<string, unknown>>; has_more: boolean; next_cursor: number | null } {
  const filtered = typeof cursor === "number" && Number.isFinite(cursor)
    ? events.filter((event) => Number(event.seq ?? 0) < cursor)
    : events;
  const page = filtered.slice(-limit);
  const hasMore = filtered.length > page.length;
  const oldest = page.length > 0 ? Number(page[0]?.seq ?? 0) : null;
  return {
    events: page,
    has_more: hasMore,
    next_cursor: hasMore && oldest !== null ? oldest : null,
  };
}

/**
 * Standard TCP NDJSON JSON-RPC 2.0 server (`ctx.herdrBridge`) exposed by Megrez
 * so Herdr clients (local `127.0.0.1` or trusted remote peers) connect directly
 * to each autonomous host without any central proxy hub.
 */
export class HerdrBridgeService extends Service<HerdrBridgeConfig> {
  static readonly inject = {
    required: ["lifeline"],
    optional: ["mizar", "team", "agy", "megrezMemory", "federation", "health", "schedules", "outbox", "inbox", "workingState"],
  };

  readonly bindHost: string;
  readonly port: number;
  readonly apiToken: string;
  readonly homeDir: string;
  private server: net.Server | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private offRoomEvents: (() => void) | null = null;
  private offContextChange: (() => void) | null = null;
  private offScheduleEvents: (() => void) | null = null;
  private offOutboxEvents: (() => void) | null = null;
  private offQueueEvents: (() => void) | null = null;
  private offBotStatusEvents: (() => void) | null = null;
  private offTurnObserver: (() => void) | null = null;
  private clients = new Set<ConnectedClient>();
  private syntheticSeqByKey = new Map<string, number>();
  private activeTurnBySession = new Map<
    string,
    { turn: number; step: number; reasoning: string; text: string; running_tools: Array<Record<string, unknown>> }
  >();
  private turnSeqBySession = new Map<string, number>();

  constructor(ctx: Context, config: HerdrBridgeConfig = {}) {
    super(ctx, "herdrBridge", false);
    this.config = config;
    this.bindHost = config.bindHost || process.env.MEGREZ_HERDR_BIND || "0.0.0.0";
    this.port =
      config.port === false
        ? 0
        : Number(config.port ?? process.env.MEGREZ_HERDR_PORT ?? DEFAULT_HERDR_BRIDGE_PORT);
    this.homeDir = config.homeDir ? path.resolve(expandHomePath(config.homeDir)) : resolveMegrezHome();
    this.apiToken = ensureMegrezApiToken(this.homeDir);
  }

  private nextSeq(key: string, minBase = 0): number {
    const next = Math.max((this.syntheticSeqByKey.get(key) ?? 0) + 1, minBase + 1);
    this.syntheticSeqByKey.set(key, next);
    return next;
  }

  private broadcastToBot(botId: string, method: string, params: Record<string, unknown>): void {
    const sid = typeof params.session_id === "string" ? params.session_id : null;
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const c of this.clients) {
      if (!c.authed || c.botId !== botId || c.socket.destroyed) continue;
      if (sid && sid !== (c.sessionKey ?? `dm:${botId}`)) continue;
      try {
        c.socket.write(line);
      } catch {
        // ignore broken socket
      }
    }
  }

  private broadcastToRoom(roomId: string, method: string, params: Record<string, unknown>): void {
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const c of this.clients) {
      if (c.authed && c.roomId === roomId && !c.socket.destroyed) {
        try {
          c.socket.write(line);
        } catch {
          // ignore broken socket
        }
      }
    }
  }

  private broadcastAll(method: string, params: Record<string, unknown>): void {
    const line = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    for (const c of this.clients) {
      if (c.authed && !c.socket.destroyed) {
        try {
          c.socket.write(line);
        } catch {
          // ignore broken socket
        }
      }
    }
  }

  private buildBotStatusEventPayload(botId: string): Record<string, unknown> | null {
    if (!botId) return null;
    const hostId = this.ctx.federation?.hostId ?? "local";
    const live =
      typeof this.ctx.team?.getBotLiveStatusDetail === "function"
        ? this.ctx.team.getBotLiveStatusDetail(botId)
        : null;
    if (live) {
      return {
        host_id: hostId,
        bot_id: botId,
        address: `${botId}@${hostId}`,
        status: live.status,
        primary_state: live.primaryState,
        substate: live.substate,
        active_count: live.activeCount,
        queued_count: live.queuedCount,
        active_sessions: live.activeSessions,
        severity: live.severity,
        reason: live.reason ?? null,
        dm_done_at: live.dmDoneAt,
        updated_at: live.updatedAt,
      };
    }
    const activeTurns = this.ctx.lifeline.getBotActiveTurns?.(botId) ?? [];
    const activeCount = activeTurns.length;
    const queuedCount = this.ctx.lifeline.getBotQueuedCount?.(botId) ?? 0;
    const lastError = this.ctx.lifeline.getBotLastError?.(botId) ?? null;
    const status = lastError
      ? "error"
      : activeCount > 0
        ? "working"
        : queuedCount > 0
          ? "queued"
          : "idle";
    return {
      host_id: hostId,
      bot_id: botId,
      address: `${botId}@${hostId}`,
      status,
      primary_state: lastError ? "needs_you" : activeCount > 0 || queuedCount > 0 ? "working" : "idle",
      substate: activeCount > 0 ? (activeTurns[0]?.substate ?? "think") : null,
      active_count: activeCount,
      queued_count: queuedCount,
      active_sessions: activeTurns.map((t) => t.lifelineKey),
      severity: lastError ? "error" : null,
      reason: lastError?.error ?? null,
      dm_done_at: this.ctx.lifeline.getBotDmDoneAt?.(botId) ?? 0,
      updated_at: Date.now(),
    };
  }

  private metaFilePath(): string {
    return path.join(this.homeDir, "herdr-bridge.json");
  }

  protected async start(): Promise<void> {
    if (!this.port || this.port <= 0) return;
    const reporter = this.ctx.health?.claim("herdr-bridge", this.ctx);

    const srv = net.createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.port, this.bindHost, () => {
        srv.off("error", reject);
        resolve();
      });
    });
    this.server = srv;

    const metaPath = this.metaFilePath();
    mkdirSync(path.dirname(metaPath), { recursive: true, mode: 0o700 });
    const resolvedHostId = (
      this.config.hostId?.trim() ||
      this.ctx.federation?.hostId ||
      process.env.MEGREZ_HOST_ID?.trim() ||
      os.hostname().split(".")[0] ||
      "local"
    ).toLowerCase();
    writeFileSync(
      metaPath,
      `${JSON.stringify(
        {
          pid: process.pid,
          host_id: resolvedHostId,
          bind_host: this.bindHost,
          port: this.port,
          ips: collectPrivateIPv4s(),
          tcp_addr: `127.0.0.1:${this.port}`,
          started_at_ms: Date.now(),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    if (this.ctx.federation) {
      this.offRoomEvents = this.ctx.federation.onRoomEvent((event, payload) => {
        if (event === "room.message" && typeof payload.room_id === "string" && payload.message) {
          this.broadcastToRoom(payload.room_id, "event.committed", {
            session_id: `room:${payload.room_id}`,
            ...roomMessageEvent(payload.message as FederatedRoomMessage),
          });
          this.broadcastToRoom(payload.room_id, "room.message", payload);
        } else if (event === "room.updated" && payload.room) {
          this.broadcastToRoom((payload.room as FederatedRoomRecord).id, event, payload);
        } else if (event === "room.member_state" && typeof payload.room_id === "string") {
          const busy = payload.state === "thinking";
          this.broadcastToRoom(payload.room_id, "turn.state", {
            session_id: `room:${payload.room_id}`,
            state: busy ? "streaming" : "idle",
            turn: 1,
            step: busy ? 1 : 0,
            member: payload.member,
          });
        }
      });
    }

    this.offContextChange = this.ctx.lifeline.onContextChange((botId, key, used, size) => {
      this.broadcastToBot(botId, "context.updated", {
        session_id: key,
        context: { used_tokens: used, max_tokens: size },
      });
    });

    if (this.ctx.schedules) {
      this.offScheduleEvents = this.ctx.schedules.onEvent((event, payload) => {
        this.broadcastAll(event, payload);
      });
    }

    if (this.ctx.outbox) {
      this.offOutboxEvents = this.ctx.outbox.onEvent((event, payload) => {
        const botId = typeof payload.bot_id === "string" ? payload.bot_id : "";
        if (botId) {
          this.broadcastToBot(botId, event, payload);
        } else {
          this.broadcastAll(event, payload);
        }
      });
    }

    this.offQueueEvents = this.ctx.lifeline.onQueueChange((key, items) => {
      const m = /^(?:dm|task):([^:]+)/.exec(key);
      if (!m?.[1]) return;
      this.broadcastToBot(m[1], "queue.updated", {
        session_id: key,
        queued_inputs: items,
      });
    });

    const broadcastBotStatus = (botId: string) => {
      const payload = this.buildBotStatusEventPayload(botId);
      if (!payload) return;
      this.broadcastAll("bot.status", payload);
    };
    if (typeof this.ctx.team?.onBotStatusChange === "function") {
      this.offBotStatusEvents = this.ctx.team.onBotStatusChange((ev) => {
        const hostId = this.ctx.federation?.hostId ?? "local";
        this.broadcastAll("bot.status", {
          host_id: hostId,
          bot_id: ev.botId,
          address: `${ev.botId}@${hostId}`,
          status: ev.snapshot.status,
          primary_state: ev.snapshot.primaryState,
          substate: ev.snapshot.substate,
          active_count: ev.snapshot.activeCount,
          queued_count: ev.snapshot.queuedCount,
          active_sessions: ev.snapshot.activeSessions,
          severity: ev.snapshot.severity,
          reason: ev.snapshot.reason ?? null,
          dm_done_at: ev.snapshot.dmDoneAt,
          updated_at: ev.snapshot.updatedAt,
        });
      });
    } else if (typeof this.ctx.lifeline?.onBotStatusChange === "function") {
      this.offBotStatusEvents = this.ctx.lifeline.onBotStatusChange((botId) => {
        broadcastBotStatus(botId);
      });
    }

    // Subscribe ONCE to LifelineService's unified Turn Bus (eta-style):
    // EVERY dm:<botId> turn — whether triggered by Herdr UI, Inbox hc events, Schedules,
    // cross-host Peer RPC, or external channels — streams identically to all connected clients.
    this.offTurnObserver = this.ctx.lifeline.registerTurnObserver({
      onTurnStart: (turnCtx) => {
        const bot = turnCtx.bot;
        const dmKey = `dm:${bot.id}`;
        const isTaskKey = turnCtx.lifelineKey.startsWith(`task:${bot.id}:`);
        if (turnCtx.lifelineKey !== dmKey && !isTaskKey) return null;
        const sessionKey = turnCtx.lifelineKey;

        const turnNum = (this.turnSeqBySession.get(sessionKey) ?? 0) + 1;
        this.turnSeqBySession.set(sessionKey, turnNum);

        const commitUser = (text: string, images: readonly ImageAttachment[] = []) => {
          this.broadcastToBot(bot.id, "event.committed", {
            session_id: sessionKey,
            seq: this.nextSeq(sessionKey),
            kind: "user",
            payload: { type: "user", text, images },
          });
        };

        const cleanInput = stripChannelHeader(turnCtx.input);
        const isSyntheticOrigin =
          !isTaskKey &&
          (Boolean(turnCtx.injectAsSystemReminder) ||
            turnCtx.triggerSource === "schedule" ||
            turnCtx.triggerSource === "peer" ||
            turnCtx.triggerSource === "system" ||
            turnCtx.triggerSource === "verify" ||
            isSystemReminderText(cleanInput) ||
            isDelegationOrTeamMessageText(cleanInput) ||
            cleanInput.startsWith("<routine-run"));

        if (isSyntheticOrigin) {
          const compact = compactTurnNoticeText(unwrapSystemReminder(cleanInput));
          this.broadcastToBot(bot.id, "event.committed", {
            session_id: sessionKey,
            seq: this.nextSeq(sessionKey),
            kind: "turn-notice",
            payload: {
              type: "turn-notice",
              detail: {
                severity: "info",
                origin:
                  turnCtx.triggerSource && turnCtx.triggerSource !== "user"
                    ? turnCtx.triggerSource
                    : turnCtx.injectAsSystemReminder ||
                        isSystemReminderText(cleanInput) ||
                        isDelegationOrTeamMessageText(cleanInput)
                      ? "peer"
                      : "system",
                text: compact,
              },
            },
          });
        } else {
          commitUser(cleanInput, turnCtx.images);
        }

        const turnState = {
          turn: turnNum,
          step: 1,
          reasoning: "",
          text: "",
          running_tools: [] as Array<Record<string, unknown>>,
        };
        this.activeTurnBySession.set(sessionKey, turnState);
        this.broadcastToBot(bot.id, "turn.state", {
          session_id: sessionKey,
          state: "streaming",
          substate: this.ctx.lifeline.getSessionSubstate?.(sessionKey) ?? "think",
          turn: turnNum,
          step: 1,
          trigger: turnCtx.triggerSource,
          can_resume: false,
        });

        const toolArgsByCallId = new Map<string, unknown>();
        const sink: TurnObserver = {
          onStepStart: (ev) => {
            turnState.step = ev.step;
            this.broadcastToBot(bot.id, "turn.state", {
              session_id: sessionKey,
              state: "streaming",
              substate: this.ctx.lifeline.getSessionSubstate?.(sessionKey) ?? "think",
              turn: turnNum,
              step: ev.step,
            });
          },
          onReasoningDelta: (delta) => {
            turnState.reasoning += delta;
            this.broadcastToBot(bot.id, "stream.delta", {
              session_id: sessionKey,
              turn: turnNum,
              step: turnState.step,
              kind: "reasoning",
              delta,
            });
          },
          onTextDelta: (delta) => {
            turnState.text += delta;
            this.broadcastToBot(bot.id, "stream.delta", {
              session_id: sessionKey,
              turn: turnNum,
              step: turnState.step,
              kind: "text",
              delta,
            });
          },
          onToolCall: (ev) => {
            // Flush any already-streamed assistant note/reasoning BEFORE the tool runs
            // so long-running tool calls never visually freeze the preceding message.
            if (turnState.text || turnState.reasoning) {
              const blocks: Array<Record<string, unknown>> = [];
              if (turnState.reasoning) {
                blocks.push({ type: "reasoning", text: turnState.reasoning });
              }
              if (turnState.text) {
                blocks.push({ type: "text", text: turnState.text });
              }
              this.broadcastToBot(bot.id, "event.committed", {
                session_id: sessionKey,
                seq: this.nextSeq(sessionKey),
                kind: "assistant",
                payload: { type: "assistant", blocks },
              });
              turnState.text = "";
              turnState.reasoning = "";
            }
            toolArgsByCallId.set(ev.callId, ev.arguments);
            turnState.running_tools.push({
              call_id: ev.callId,
              name: ev.name,
              arguments: ev.arguments,
              output_tail: "",
            });
            this.broadcastToBot(bot.id, "event.committed", {
              session_id: sessionKey,
              seq: this.nextSeq(sessionKey),
              kind: "tool-call",
              payload: {
                type: "tool-call",
                detail: {
                  call_id: ev.callId,
                  name: ev.name,
                  arguments: ev.arguments,
                  turn: turnNum,
                  step: turnState.step,
                },
              },
            });
          },
          onToolUpdate: (ev) => {
            this.broadcastToBot(bot.id, "stream.delta", {
              session_id: sessionKey,
              turn: turnNum,
              step: turnState.step,
              kind: "tool_output",
              call_id: ev.toolCallId,
              delta: `${ev.preview ?? ""}\n`,
            });
          },
          onToolResult: (ev) => {
            turnState.running_tools = turnState.running_tools.filter(
              (t) => t.call_id !== ev.toolCallId,
            );
            this.broadcastToBot(bot.id, "event.committed", {
              session_id: sessionKey,
              seq: this.nextSeq(sessionKey),
              kind: "tool-result",
              payload: {
                type: "tool-result",
                tool_call_id: ev.toolCallId,
                name: ev.name,
                content: trimToolContent(ev.content ?? "", ev.name, 6_000),
                is_error: Boolean(ev.isError || ev.blocked),
                meta: buildToolMeta(ev.name, toolArgsByCallId.get(ev.toolCallId)),
              },
            });
          },
          onStepEnd: () => {
            if (turnState.text || turnState.reasoning) {
              const blocks: Array<Record<string, unknown>> = [];
              if (turnState.reasoning) {
                blocks.push({ type: "reasoning", text: turnState.reasoning });
              }
              if (turnState.text) {
                blocks.push({ type: "text", text: turnState.text });
              }
              this.broadcastToBot(bot.id, "event.committed", {
                session_id: sessionKey,
                seq: this.nextSeq(sessionKey),
                kind: "assistant",
                payload: { type: "assistant", blocks },
              });
              turnState.text = "";
              turnState.reasoning = "";
            }
          },
          onSteerApplied: (ev) => {
            const text = stripChannelHeader(typeof ev.text === "string" ? ev.text : "");
            if (!text.trim() && !ev.images?.length) return;
            if (isSystemReminderText(text) || isDelegationOrTeamMessageText(text)) {
              const compact = compactTurnNoticeText(unwrapSystemReminder(text));
              if (!compact) return;
              this.broadcastToBot(bot.id, "event.committed", {
                session_id: sessionKey,
                seq: this.nextSeq(sessionKey),
                kind: "turn-notice",
                payload: {
                  type: "turn-notice",
                  detail: {
                    severity: "info",
                    origin: "peer",
                    text: compact,
                  },
                },
              });
            } else {
              commitUser(text, ev.images);
            }
          },
          onHandoffStart: (ev) => {
            this.broadcastToBot(bot.id, "handoff.state", { session_id: sessionKey, active: ev });
          },
          onHandoffEnd: (ev) => {
            this.broadcastToBot(bot.id, "handoff.state", {
              session_id: sessionKey,
              active: null,
              outcome: ev.outcome,
            });
          },
          onError: (message) => {
            this.broadcastToBot(bot.id, "event.committed", {
              session_id: sessionKey,
              seq: this.nextSeq(sessionKey),
              kind: "turn-notice",
              payload: { type: "turn-notice", detail: { severity: "error", text: message } },
            });
          },
        };
        return sink;
      },
      onTurnEnd: async (turnCtx, res) => {
        const bot = turnCtx.bot;
        const dmKey = `dm:${bot.id}`;
        const isTaskKey = turnCtx.lifelineKey.startsWith(`task:${bot.id}:`);
        if (turnCtx.lifelineKey !== dmKey && !isTaskKey) return;
        const sessionKey = turnCtx.lifelineKey;
        const turnState = this.activeTurnBySession.get(sessionKey);
        this.activeTurnBySession.delete(sessionKey);
        const turnNum = turnState?.turn ?? this.turnSeqBySession.get(sessionKey) ?? 1;

        if (turnState && (turnState.text || turnState.reasoning)) {
          const blocks: Array<Record<string, unknown>> = [];
          if (turnState.reasoning) blocks.push({ type: "reasoning", text: turnState.reasoning });
          if (turnState.text) blocks.push({ type: "text", text: turnState.text });
          this.broadcastToBot(bot.id, "event.committed", {
            session_id: sessionKey,
            seq: this.nextSeq(sessionKey),
            kind: "assistant",
            payload: { type: "assistant", blocks },
          });
        }
        this.broadcastToBot(bot.id, "event.committed", {
          session_id: sessionKey,
          seq: this.nextSeq(sessionKey),
          kind: "turn-end",
          payload: {
            type: "turn-end",
            detail: {
              turn: turnNum,
              reason: res.reason ?? "completed",
              can_resume: Boolean(res.canResume),
              error: res.error ?? null,
            },
          },
        });
        this.broadcastToBot(bot.id, "turn.state", {
          session_id: sessionKey,
          state: "idle",
          substate: null,
          turn: turnNum,
          step: 0,
          can_resume: Boolean(res.canResume),
          ...(sessionKey === dmKey
            ? { dm_done_at: this.ctx.lifeline.getBotDmDoneAt?.(bot.id) ?? 0 }
            : {}),
        });
        const pressure = await this.ctx.lifeline.getContextPressure(sessionKey, undefined, bot.id).catch(() => null);
        if (pressure) {
          this.broadcastToBot(bot.id, "context.updated", {
            session_id: sessionKey,
            context: {
              used_tokens: pressure.estimatedTokens,
              max_tokens: pressure.contextWindow,
            },
          });
        }
      },
    });

    this.keepaliveTimer = setInterval(() => {
      const ts = Date.now();
      for (const c of this.clients) {
        if (!c.authed || c.socket.destroyed) continue;
        const params: Record<string, unknown> = { ts };
        if (c.botId) {
          const sessionKey = c.sessionKey ?? `dm:${c.botId}`;
          params.session_id = sessionKey;
          params.state = this.ctx.lifeline.isBusy(sessionKey) ? "streaming" : "idle";
          params.last_seq = this.syntheticSeqByKey.get(sessionKey) ?? 0;
          const botStatus = this.buildBotStatusEventPayload(c.botId);
          if (botStatus) params.bot_status = botStatus;
        }
        try {
          c.socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "host.ping", params })}\n`,
          );
        } catch {
          // ignore
        }
      }
    }, 10_000);
    this.keepaliveTimer.unref?.();

    reporter?.ok(`tcp://${this.bindHost}:${this.port}`);
    logger.info(`Herdr JSON-RPC bridge listening on ${this.bindHost}:${this.port}`);
  }

  protected async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this.offRoomEvents?.();
    this.offRoomEvents = null;
    this.offContextChange?.();
    this.offContextChange = null;
    this.offScheduleEvents?.();
    this.offScheduleEvents = null;
    this.offOutboxEvents?.();
    this.offOutboxEvents = null;
    this.offQueueEvents?.();
    this.offQueueEvents = null;
    this.offBotStatusEvents?.();
    this.offBotStatusEvents = null;
    this.offTurnObserver?.();
    this.offTurnObserver = null;
    this.activeTurnBySession.clear();
    for (const c of this.clients) {
      try {
        c.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      const metaPath = this.metaFilePath();
      if (existsSync(metaPath)) unlinkSync(metaPath);
    } catch {
      // ignore
    }
  }

  private handleSocket(socket: net.Socket): void {
    socket.setNoDelay?.(true);
    socket.setKeepAlive?.(true, 10_000);
    const client: ConnectedClient = { socket, authed: false, botId: null, roomId: null };
    this.clients.add(client);

    const writeRes = (id: unknown, result: unknown) => {
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      }
    };
    const writeErr = (id: unknown, err: unknown) => {
      if (!socket.destroyed) {
        const message = err instanceof Error ? err.message : String(err);
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`,
        );
      }
    };

    let buf = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let req: { id?: unknown; method?: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(line);
        } catch {
          continue;
        }
        if (req.id === undefined || !req.method) continue;
        void this.dispatchRpc(client, req.method, req.params ?? {})
          .then((res) => writeRes(req.id, res))
          .catch((err) => writeErr(req.id, err));
      }
    });

    const cleanup = () => {
      this.clients.delete(client);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private resolveBot(botId?: string | null): MegrezBotConfig {
    if (botId?.trim()) {
      const found = this.ctx.team?.findBotByRef(botId.trim());
      if (found) return found;
      throw new Error(`Bot "${botId}" not found on host "${this.ctx.federation?.hostId ?? "local"}"`);
    }
    return (
      this.ctx.team?.getDefaultBot() ?? {
        id: "chief",
        name: "Chief",
        role: "Chief of Staff",
      }
    );
  }

  private resolveManagedBot(botId: string, expectedUuid: string): MegrezBotConfig {
    const cleanId = botId.trim();
    const bots = this.ctx.team?.listBots() ?? [];
    const bot =
      bots.find((b) => b.id === cleanId) ??
      bots.find((b) => b.id.toLowerCase() === cleanId.toLowerCase());
    const hostId = this.ctx.federation?.hostId ?? "local";
    if (!bot) throw new Error(`Bot "${cleanId}" not found on host "${hostId}"`);
    const actualUuid = typeof bot.uuid === "string" ? bot.uuid.trim() : "";
    if (!actualUuid || actualUuid.toLowerCase() !== expectedUuid.trim().toLowerCase()) {
      throw new Error(`Bot UUID mismatch for "${bot.id}@${hostId}"`);
    }
    return bot;
  }

  private assertBotSessionKey(bot: MegrezBotConfig, candidate: string): string {
    const dmKey = `dm:${bot.id}`;
    if (candidate === dmKey) return dmKey;
    const taskPrefix = `task:${bot.id}:`;
    if (candidate.startsWith(taskPrefix) && candidate.length > taskPrefix.length) return candidate;
    throw new Error(`Session "${candidate}" does not belong to bot "${bot.id}"`);
  }

  private async loadBotUiEvents(
    bot: MegrezBotConfig,
    dmKey: string,
    limit: number,
    opts?: { includeArchived?: boolean; fetchLimit?: number },
  ): Promise<{ events: Array<Record<string, unknown>>; archivedParts: number }> {
    const life = this.ctx.lifeline.getLifeline(dmKey);
    const archivedParts = life?.segments.length ?? 0;
    const fetchLimit = opts?.fetchLimit ?? Math.max(limit * 4, 160);

    if (life && !opts?.includeArchived) {
      const history = await this.ctx.lifeline.activeHistory(dmKey, fetchLimit, bot).catch(() => null);
      if (history?.messages.length) {
        const mapped = mapMizarHistoryToUiEvents(history.messages, dmKey);
        if (mapped.length) return { events: mapped, archivedParts };
      }
    }

    const hist = await this.ctx.lifeline.getFullHistory(dmKey, {
      all: Boolean(opts?.includeArchived),
      limit: Math.max(limit, fetchLimit),
    });
    return {
      events: mapLifelineRowsToUiEvents(hist.messages ?? [], dmKey),
      archivedParts: hist.archivedParts ?? archivedParts,
    };
  }

  private async buildBotSnapshot(
    bot: MegrezBotConfig,
    limit = 40,
    sessionKey = `dm:${bot.id}`,
  ): Promise<Record<string, unknown>> {
    const pageSize = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.floor(limit))) : 40;
    const life = this.ctx.lifeline.getLifeline(sessionKey);
    const [uiHist, snapshot] = await Promise.all([
      this.loadBotUiEvents(bot, sessionKey, pageSize, { fetchLimit: Math.max(pageSize * 4, 160) }),
      sessionConfig(this.ctx, bot, sessionKey),
    ]);
    const page = paginateUiEvents(uiHist.events, pageSize);
    const events = page.events;
    const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq ?? 0)), 0);
    if (maxSeq > (this.syntheticSeqByKey.get(sessionKey) ?? 0)) {
      this.syntheticSeqByKey.set(sessionKey, maxSeq);
    }
    const busy = this.ctx.lifeline.isBusy(sessionKey);
    const activeTurn = busy ? (this.activeTurnBySession.get(sessionKey) ?? null) : null;
    const cwd = bot.cwd ?? this.ctx.lifeline.workspaceRoot;

    return {
      session: {
        id: sessionKey,
        title: bot.name || bot.id,
        cwd,
        machine: this.ctx.federation?.hostId ?? null,
        created_at: life?.activeStartedAtMs ?? Date.now(),
        updated_at: Date.now(),
        handoff_segments: uiHist.archivedParts,
      },
      ...this.ctx.lifeline.engineProtocol(bot),
      state: busy ? "streaming" : "idle",
      bot_status: this.buildBotStatusEventPayload(bot.id),
      can_resume: this.ctx.lifeline.canResume(sessionKey),
      handoff_active: null,
      handoff_segments: uiHist.archivedParts,
      last_turn_trigger: "user",
      ...snapshot,
      events,
      has_more: page.has_more,
      next_cursor: page.next_cursor,
      active_turn: activeTurn,
      pending_interactions: [],
      queued_inputs: this.ctx.lifeline.listQueued(sessionKey),
      subagents: [],
      native_schedules: this.ctx.schedules?.listSummaries({ includeDisabled: true }) ?? [],
      ...(this.ctx.outbox
        ? (() => {
            const obx = this.ctx.outbox.poll({
              botId: bot.id,
              unackedOnly: true,
              limit: 30,
            });
            return {
              outbox_cursor: obx.latestCursor,
              outbox_events: obx.items,
              outbox_unacked_l2: obx.unackedL2Count,
            };
          })()
        : { outbox_cursor: 0, outbox_events: [], outbox_unacked_l2: 0 }),
      health: {
        backend: "megrez-lifeline",
        breaker: { state: "closed", consecutiveCrashes: 0 },
      },
    };
  }

  private async authenticate(client: ConnectedClient, params: Record<string, unknown>) {
    if (!tokenEquals(this.apiToken, params.token)) {
      throw new Error("Unauthorized Megrez api_token");
    }
    client.authed = true;
    const hostId = this.ctx.federation?.hostId ?? "local";
    const roomId = typeof params.room_id === "string" ? params.room_id.trim() : null;
    const botId = typeof params.bot_id === "string" ? params.bot_id.trim() : null;

    if (roomId) {
      client.roomId = roomId;
      client.botId = null;
      const snapshot = params.include_snapshot
        ? buildRoomSnapshot(this.ctx, roomId, Number(params.snapshot_limit ?? 80))
        : undefined;
      return {
        ok: true,
        pid: process.pid,
        host_id: hostId,
        room_id: roomId,
        session_id: `room:${roomId}`,
        protocol: "megrez-room",
        protocol_version: "2.0",
        ...(snapshot ? { snapshot } : {}),
      };
    }

    if (botId) {
      const bot = this.resolveBot(botId);
      client.botId = bot.id;
      client.sessionKey = null;
      client.roomId = null;
      const snapshot = params.include_snapshot
        ? await this.buildBotSnapshot(bot, Number(params.snapshot_limit ?? 40))
        : undefined;
      return {
        ok: true,
        pid: process.pid,
        host_id: hostId,
        bot_id: bot.id,
        session_id: `dm:${bot.id}`,
        cwd: bot.cwd ?? this.ctx.lifeline.workspaceRoot,
        machine: hostId,
        ...this.ctx.lifeline.engineProtocol(bot),
        ...(snapshot ? { snapshot } : {}),
      };
    }

    return {
      ok: true,
      pid: process.pid,
      host_id: hostId,
      role: "megrez-host",
      protocol: "megrez-lifeline",
      protocol_version: "2.0",
    };
  }

  private async dispatchRpc(
    client: ConnectedClient,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === "auth.hello") return this.authenticate(client, params);

    if (!client.authed) throw new Error("Unauthorized");

    if (method === "host.info" || method === "bots.list") return hostInfo(this.ctx, this.port);
    if (method === "federation.discover") {
      const peers = await this.ctx.federation?.discoverPeers({ force: Boolean(params.force) });
      return { ok: true, host_id: this.ctx.federation?.hostId ?? "local", peers: peers ?? [] };
    }
    if (method.startsWith("peer.")) {
      if (!this.ctx.federation) throw new Error("FederationService not enabled");
      return this.ctx.federation.handleIncomingPeerRpc(method, params);
    }

    if (method.startsWith("schedules.")) {
      return dispatchScheduleRpc(this.ctx.schedules, method, params, client.botId);
    }

    if (method.startsWith("outbox.") || method.startsWith("inbox.")) {
      return dispatchMailboxRpc(this.ctx, method, params, client.botId);
    }
    if (method.startsWith("working_state.")) {
      return dispatchWorkingStateRpc(this.ctx, method, params, client.botId);
    }
    if (method.startsWith("room.")) {
      return dispatchRoomRpc(this.ctx, method, params, client.roomId);
    }
    if (client.roomId) return dispatchRoomSession(this.ctx, client.roomId, method, params);

    if (method === "bot.create") {
      return dispatchBotRpc(this.ctx, null, method, params, () => undefined);
    }
    if (
      method === "bot.delete" ||
      method === "bot.inspect" ||
      method === "bot.set_workspace" ||
      method === "bot.rename" ||
      method === "bot.recover"
    ) {
      const targetIds = new Set<string>();
      for (const raw of [
        client.botId,
        params.bot_id,
        method === "bot.delete" ? params.id : undefined,
      ]) {
        if (typeof raw !== "string") continue;
        const clean = raw.trim();
        if (!clean) throw new Error(`Method "${method}" requires a non-empty explicit bot target`);
        targetIds.add(clean);
      }
      if (targetIds.size === 0) throw new Error(`Method "${method}" requires an explicit bot target`);
      if (targetIds.size > 1) {
        throw new Error(`Conflicting bot targets for "${method}": ${Array.from(targetIds).join(", ")}`);
      }
      const requestedBotId = Array.from(targetIds)[0]!;
      const expectedUuid = typeof params.expected_bot_uuid === "string" ? params.expected_bot_uuid.trim() : "";
      if (!expectedUuid) throw new Error(`Method "${method}" requires expected_bot_uuid`);
      const managedBot = this.resolveManagedBot(requestedBotId, expectedUuid);
      return dispatchBotRpc(this.ctx, managedBot, method, params, (event, payload) => {
        this.broadcastToBot(managedBot.id, event, payload);
      });
    }

    const bot = this.resolveBot(
      (typeof params.bot_id === "string" ? params.bot_id : null) ?? client.botId,
    );
    if (method.startsWith("bot.")) {
      return dispatchBotRpc(this.ctx, bot, method, params, (event, payload) => {
        this.broadcastToBot(bot.id, event, payload);
      });
    }
    if (method.startsWith("memory.") || method.startsWith("proposals.")) {
      return dispatchMemoryRpc(this.ctx, bot.id, method, params);
    }
    const dmKey = `dm:${bot.id}`;
    const explicitSession = typeof params.session_id === "string" ? params.session_id.trim() : "";
    if (explicitSession) this.assertBotSessionKey(bot, explicitSession);
    const targetKey = explicitSession || client.sessionKey || dmKey;
    this.assertBotSessionKey(bot, targetKey);

    switch (method) {
      case "session.subscribe": {
        client.sessionKey = targetKey === dmKey ? null : targetKey;
        return this.buildBotSnapshot(bot, Number(params.limit ?? 40), targetKey);
      }

      case "session.events": {
        const rawLimit = Number(params.limit ?? 60);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 60;
        const rawCursor = params.cursor ?? params.before_seq;
        let cursor: number | null = null;
        if (rawCursor !== undefined && rawCursor !== null && rawCursor !== "") {
          const parsedCursor = Number(rawCursor);
          if (!Number.isFinite(parsedCursor)) throw new Error("Invalid session.events cursor");
          cursor = parsedCursor;
        }
        const includeArchived = Boolean(params.include_archived ?? params.all);
        const uiHist = await this.loadBotUiEvents(bot, targetKey, limit, {
          includeArchived,
          fetchLimit: 5000,
        });
        const page = paginateUiEvents(uiHist.events, limit, cursor);
        return {
          events: page.events,
          has_more: page.has_more,
          next_cursor: page.next_cursor,
          segment_id: targetKey,
        };
      }

      case "session.list": {
        const states = this.ctx.lifeline.listLifelines();
        const updatedByKey = new Map(states.map((state) => [state.lifelineKey, state.updatedAtMs]));
        const dmLife = this.ctx.lifeline.getLifeline(dmKey);
        const sessions: Array<Record<string, unknown>> = [
          {
            id: dmKey,
            title: `${bot.name} · Part ${dmLife?.activePartNumber ?? 1}`,
            cwd: bot.cwd ?? this.ctx.lifeline.workspaceRoot,
            updated_at: updatedByKey.get(dmKey) ?? dmLife?.activeStartedAtMs ?? 0,
            event_count: this.ctx.lifeline.chatIndex.countMessages(dmKey),
          },
        ];
        const taskKeys = new Set<string>();
        for (const state of states) {
          if (state.lifelineKey.startsWith(`task:${bot.id}:`)) taskKeys.add(state.lifelineKey);
        }
        for (const key of this.ctx.lifeline.chatIndex.listLifelineKeys(`task:${bot.id}:`)) {
          taskKeys.add(key);
        }
        for (const key of Array.from(taskKeys).sort()) {
          const life = this.ctx.lifeline.getLifeline(key);
          const slug = key.slice(`task:${bot.id}:`.length);
          sessions.push({
            id: key,
            title: life ? `Task ${slug} · Part ${life.activePartNumber}` : `Task ${slug}`,
            cwd: bot.cwd ?? this.ctx.lifeline.workspaceRoot,
            updated_at: updatedByKey.get(key) ?? life?.activeStartedAtMs ?? 0,
            event_count: this.ctx.lifeline.chatIndex.countMessages(key),
          });
        }
        return { sessions };
      }

      case "session.new": {
        const requestedTask = explicitSession.startsWith("task:") ? explicitSession : null;
        if (params.isolated === true || requestedTask) {
          if (params.isolated === true && explicitSession && !requestedTask) {
            throw new Error("Isolated session.new cannot target a DM session");
          }
          const taskKey =
            requestedTask ??
            `task:${bot.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          client.sessionKey = taskKey;
          return { session_id: taskKey };
        }
        if (this.ctx.lifeline.isBusy(dmKey)) {
          throw new Error("当前正在回复，请先停止再开启新段");
        }
        await this.ctx.lifeline.startNewPart(dmKey, { bot, withHandoff: false, reason: "manual" });
        client.sessionKey = null;
        this.broadcastToBot(bot.id, "session.switched", { session_id: dmKey, new_session_id: dmKey });
        return { session_id: dmKey };
      }

      case "turn.submit":
        return submitTurn(this.ctx, bot, targetKey, params, (this.turnSeqBySession.get(targetKey) ?? 0) + 1);

      case "queue.remove":
      case "queue.steer": {
        const id = String(params.id ?? "").trim();
        if (!id) throw new Error(`${method} requires id`);
        const result = method === "queue.remove"
          ? this.ctx.lifeline.removeQueued(targetKey, id)
          : await this.ctx.lifeline.promoteQueuedToSteer(targetKey, id);
        const removed = "removed" in result ? result.removed === true : false;
        const accepted = "accepted" in result ? result.accepted === true : false;
        return { ok: method === "queue.remove" ? removed : accepted, ...result };
      }

      case "turn.cancel": {
        const result = await this.ctx.lifeline.stopTurn(targetKey, { clearQueue: false });
        return {
          ok: result.cancelled === true,
          cancelled: result.cancelled === true,
          clearedQueue: result.clearedQueue,
        };
      }

      case "capabilities.list":
        return listCapabilities(this.ctx, bot);
      case "session.config":
      case "config.set_model":
      case "config.set_reasoning_effort": {
        const { event, response } = await dispatchConfigRpc(this.ctx, bot, method, params);
        this.broadcastToBot(bot.id, "config.updated", { session_id: dmKey, ...event });
        return response;
      }

      default:
        throw new Error(`Unknown Megrez Herdr RPC method: ${method}`);
    }
  }
}
