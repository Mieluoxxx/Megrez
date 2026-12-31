import type readline from "node:readline";

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

export async function runWithEscInterrupt(
  rl: readline.Interface,
  onInterrupt: () => Promise<void> | void,
  task: () => Promise<void>,
): Promise<void> {
  if (!process.stdin.isTTY) {
    await task();
    return;
  }
  let triggered = false;
  rl.pause();
  const wasRaw = Boolean(process.stdin.isRaw);
  if (!wasRaw && typeof process.stdin.setRawMode === "function") {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  const onData = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    // Bare Esc (0x1b) or Ctrl+C (0x03) while turn is streaming
    const isEsc = buf.length === 1 && buf[0] === 0x1b;
    const isCtrlC = buf.length === 1 && buf[0] === 0x03;
    if ((isEsc || isCtrlC) && !triggered) {
      triggered = true;
      void onInterrupt();
    }
  };
  process.stdin.on("data", onData);
  try {
    await task();
  } finally {
    process.stdin.off("data", onData);
    rl.resume();
  }
}


export const ansi = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[90m" : "",
  white: USE_COLOR ? "\x1b[37m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
  boldCyan: USE_COLOR ? "\x1b[1;36m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  boldGreen: USE_COLOR ? "\x1b[1;32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  boldYellow: USE_COLOR ? "\x1b[1;33m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  boldRed: USE_COLOR ? "\x1b[1;31m" : "",
  magenta: USE_COLOR ? "\x1b[35m" : "",
};

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export function charDisplayWidth(cp: number): number {
  if (
    cp === 0 ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(str: string): number {
  let width = 0;
  for (const ch of stripAnsi(str)) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

export function padDisplay(
  str: string,
  targetWidth: number,
  align: "left" | "right" = "left",
): string {
  const pad = Math.max(0, targetWidth - displayWidth(str));
  return align === "right" ? `${" ".repeat(pad)}${str}` : `${str}${" ".repeat(pad)}`;
}

export function truncateDisplay(str: string, maxWidth: number): string {
  if (maxWidth <= 1) return "";
  if (displayWidth(str) <= maxWidth) return str;
  let width = 0;
  let out = "";
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    const w = cp !== undefined ? charDisplayWidth(cp) : 1;
    if (width + w > maxWidth - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

export function summarizeToolArgs(rawArgs?: string): string {
  if (!rawArgs?.trim()) return "";
  try {
    const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const priority = [
      "target",
      "name",
      "to",
      "bot",
      "action",
      "query",
      "path",
      "file",
      "command",
      "topic",
      "role",
      "goal",
    ];
    const keys = [
      ...priority.filter((k) => parsed[k] !== undefined && parsed[k] !== null && parsed[k] !== ""),
      ...Object.keys(parsed).filter(
        (k) =>
          !priority.includes(k) &&
          parsed[k] !== undefined &&
          parsed[k] !== null &&
          parsed[k] !== "",
      ),
    ];
    const parts: string[] = [];
    for (const k of keys.slice(0, 2)) {
      const v = parsed[k];
      const text =
        typeof v === "string"
          ? v.replace(/\s+/g, " ").trim()
          : JSON.stringify(v);
      if (!text) continue;
      parts.push(`${k}=${truncateDisplay(text, 24)}`);
    }
    return parts.join(" ");
  } catch {
    return "";
  }
}

export function summarizeToolError(content?: string): string {
  if (!content?.trim()) return "failed";
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("[ERROR "));
  const first = (lines[0] ?? content.trim()).replace(/\s+/g, " ");
  return truncateDisplay(first, 64);
}

export interface ToolLineState {
  callId: string;
  name: string;
  summary: string;
  preview?: string;
  status: "running" | "done" | "error";
  errorMsg?: string;
  startedAtMs: number;
  durationMs?: number;
}

/**
 * Agy-style CLI turn renderer with 4-state signal lights:
 * - `○` (hollow circle): thinking / authoring tool calls
 * - `●` (yellow circle): tool executing
 * - `●` (green circle):  tool succeeded (updated in place on TTY)
 * - `●` (red circle):    tool error / blocked (updated in place on TTY)
 */
export class CliTurnRenderer {
  private readonly isTty = Boolean(process.stdout.isTTY);
  private wroteText = false;
  private atLineStart = true;
  private stepNumber = 0;

  private draftingActive = false;
  private draftingLabel = "Writing tools...";
  private draftingStartMs = 0;
  private reasoningStartMs: number | null = null;
  private reasoningChars = 0;
  private draftingTimer: NodeJS.Timeout | null = null;
  private idleAfterTextTimer: NodeJS.Timeout | null = null;

  private activeTools: ToolLineState[] = [];
  private renderedToolLines = 0;

  private maxLineCols(): number {
    return Math.max(48, (process.stdout.columns ?? 100) - 2);
  }

  private clearIdleAfterTextTimer(): void {
    if (this.idleAfterTextTimer) {
      clearTimeout(this.idleAfterTextTimer);
      this.idleAfterTextTimer = null;
    }
  }

  private stopDraftingTimer(): void {
    if (this.draftingTimer) {
      clearInterval(this.draftingTimer);
      this.draftingTimer = null;
    }
  }

  private renderDraftingLine(): void {
    if (!this.isTty || !this.draftingActive) return;
    const elapsed = formatSeconds(Date.now() - this.draftingStartMs);
    const label = this.reasoningStartMs
      ? `Thinking... ${elapsed}  (Esc to stop)`
      : `${this.draftingLabel} ${elapsed}  (Esc to stop)`;
    const line = `${ansi.white}○${ansi.reset} ${ansi.dim}${truncateDisplay(label, this.maxLineCols() - 2)}${ansi.reset}`;
    process.stdout.write(`\r\x1b[2K${line}`);
  }

  private startDrafting(label: string): void {
    if (!this.isTty) return;
    if (!this.atLineStart) return;
    if (!this.draftingActive) {
      this.draftingActive = true;
      this.draftingStartMs = Date.now();
    }
    this.draftingLabel = label;
    this.renderDraftingLine();
    if (!this.draftingTimer) {
      this.draftingTimer = setInterval(() => this.renderDraftingLine(), 250);
      this.draftingTimer.unref?.();
    }
  }

  private clearDrafting(freezeThought: boolean): void {
    this.stopDraftingTimer();
    const thoughtMs =
      this.reasoningStartMs !== null && this.reasoningChars > 0
        ? Date.now() - this.reasoningStartMs
        : null;
    this.reasoningStartMs = null;
    this.reasoningChars = 0;

    if (this.isTty && this.draftingActive) {
      this.draftingActive = false;
      if (freezeThought && thoughtMs !== null && thoughtMs >= 300) {
        process.stdout.write(
          `\r\x1b[2K${ansi.dim}○ Thought for ${formatSeconds(thoughtMs)}${ansi.reset}\n`,
        );
        this.atLineStart = true;
      } else {
        process.stdout.write("\r\x1b[2K");
      }
      return;
    }
    this.draftingActive = false;
  }

  private formatToolLine(t: ToolLineState): string {
    const budget = this.maxLineCols();
    const dur =
      t.durationMs !== undefined
        ? ` ${ansi.dim}${formatSeconds(t.durationMs)}${ansi.reset}`
        : "";
    if (t.status === "running") {
      const detail = t.preview || t.summary;
      const tail = detail
        ? ` ${ansi.dim}${truncateDisplay(detail, Math.max(12, budget - t.name.length - 6))}${ansi.reset}`
        : "";
      return `${ansi.yellow}●${ansi.reset} ${ansi.boldYellow}${t.name}${ansi.reset}${tail}`;
    }
    if (t.status === "done") {
      const tail = t.summary
        ? ` ${ansi.dim}${truncateDisplay(t.summary, Math.max(12, budget - t.name.length - 14))}${ansi.reset}`
        : "";
      return `${ansi.green}●${ansi.reset} ${ansi.bold}${t.name}${ansi.reset}${tail}${dur}`;
    }
    const errText = t.errorMsg
      ? ` ${ansi.red}${truncateDisplay(t.errorMsg, Math.max(12, budget - t.name.length - 14))}${ansi.reset}`
      : ` ${ansi.red}error${ansi.reset}`;
    return `${ansi.red}●${ansi.reset} ${ansi.boldRed}${t.name}${ansi.reset}${errText}${dur}`;
  }

  private redrawToolBlock(): void {
    if (!this.isTty) return;
    if (this.renderedToolLines > 0) {
      process.stdout.write(`\x1b[${this.renderedToolLines}A`);
    }
    for (const t of this.activeTools) {
      process.stdout.write(`\r\x1b[2K${this.formatToolLine(t)}\n`);
    }
    this.renderedToolLines = this.activeTools.length;
    this.atLineStart = true;
  }

  onTurnStart(): void {
    this.startDrafting("Writing tools...");
  }

  onStepStart(step?: number): void {
    this.clearIdleAfterTextTimer();
    this.activeTools = [];
    this.renderedToolLines = 0;
    this.stepNumber = step ?? this.stepNumber + 1;
    this.reasoningStartMs = null;
    this.reasoningChars = 0;
    this.startDrafting(
      this.stepNumber > 1 ? "Writing tools..." : "Thinking...",
    );
  }

  onReasoningDelta(delta: string): void {
    this.clearIdleAfterTextTimer();
    if (this.reasoningStartMs === null) {
      this.reasoningStartMs = Date.now();
    }
    this.reasoningChars += delta.length;
    if (!this.draftingActive) {
      this.startDrafting("Thinking...");
    } else {
      this.renderDraftingLine();
    }
  }

  onTextDelta(delta: string): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(true);
    this.activeTools = [];
    this.renderedToolLines = 0;
    this.wroteText = true;
    process.stdout.write(delta);
    this.atLineStart = delta.endsWith("\n");

    if (this.isTty && (this.atLineStart || /[。！？.!?：:]\s*$/.test(delta))) {
      this.idleAfterTextTimer = setTimeout(() => {
        if (!this.atLineStart) {
          process.stdout.write("\n");
          this.atLineStart = true;
        }
        this.startDrafting("Writing tools...");
      }, 450);
      this.idleAfterTextTimer.unref?.();
    }
  }

  onToolCall(ev: { callId?: string; name: string; arguments?: string }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(true);
    if (!this.atLineStart) {
      process.stdout.write("\n");
      this.atLineStart = true;
    }
    const item: ToolLineState = {
      callId: ev.callId ?? `${ev.name}-${this.activeTools.length}`,
      name: ev.name,
      summary: summarizeToolArgs(ev.arguments),
      status: "running",
      startedAtMs: Date.now(),
    };
    this.activeTools.push(item);
    this.redrawToolBlock();
  }

  onToolUpdate(ev: { callId?: string; name: string; preview?: string }): void {
    const item =
      this.activeTools.find(
        (t) => t.status === "running" && ev.callId && t.callId === ev.callId,
      ) ??
      [...this.activeTools]
        .reverse()
        .find((t) => t.status === "running" && t.name === ev.name);
    if (!item || !ev.preview?.trim()) return;
    item.preview = ev.preview.replace(/\s+/g, " ").trim();
    this.redrawToolBlock();
  }

  onToolResult(ev: {
    callId?: string;
    name: string;
    isError?: boolean;
    blocked?: boolean;
    content?: string;
  }): void {
    let item =
      this.activeTools.find(
        (t) => t.status === "running" && ev.callId && t.callId === ev.callId,
      ) ??
      [...this.activeTools]
        .reverse()
        .find((t) => t.status === "running" && t.name === ev.name);
    if (!item) {
      item = {
        callId: ev.callId ?? ev.name,
        name: ev.name,
        summary: "",
        status: "running",
        startedAtMs: Date.now(),
      };
      this.activeTools.push(item);
    }
    item.status = ev.isError || ev.blocked ? "error" : "done";
    item.durationMs = Date.now() - item.startedAtMs;
    if (item.status === "error") {
      item.errorMsg = summarizeToolError(ev.content);
    }
    if (this.isTty) {
      this.redrawToolBlock();
    } else {
      if (!this.atLineStart) {
        process.stdout.write("\n");
      }
      process.stdout.write(`${this.formatToolLine(item)}\n`);
      this.atLineStart = true;
    }
  }

  onTurnNotice(ev: { severity?: string; text?: string }): void {
    const msg = ev.text?.trim();
    if (!msg) return;
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) process.stdout.write("\n");
    const color = ev.severity === "error" ? ansi.boldRed : ansi.dim;
    const tag = ev.severity === "warn" ? "warn" : ev.severity === "error" ? "notice" : "info";
    process.stdout.write(`${color}○ ${tag}: ${msg}${ansi.reset}\n`);
    this.atLineStart = true;
  }

  onRetry(ev: {
    attempt?: number;
    maxAttempts?: number;
    delayMs?: number;
    reason?: string;
  }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) process.stdout.write("\n");
    const delaySec =
      typeof ev.delayMs === "number" ? `${(ev.delayMs / 1000).toFixed(1)}s` : "";
    const reason = ev.reason ? `: ${ev.reason}` : "";
    process.stdout.write(
      `${ansi.dim}↻ retry ${ev.attempt ?? "?"}/${ev.maxAttempts ?? "?"}${delaySec ? ` in ${delaySec}` : ""}${reason}${ansi.reset}\n`,
    );
    this.atLineStart = true;
    this.startDrafting("Retrying...");
  }

  onSteerApplied(ev: { text?: string }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) process.stdout.write("\n");
    const preview = ev.text ? ev.text.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    process.stdout.write(
      `${ansi.dim}↳ steer applied${preview ? `: ${preview}` : ""}${ansi.reset}\n`,
    );
    this.atLineStart = true;
    this.startDrafting("Thinking...");
  }

  onHandoffStart(trigger?: string): void {
    this.clearIdleAfterTextTimer();
    this.startDrafting(`Context handoff (${trigger ?? "auto"})...`);
  }

  onHandoffEnd(ev: {
    outcome?: string;
    tokensBefore?: number;
    tokensAfter?: number;
    title?: string | null;
  }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (ev.outcome === "sealed") {
      if (!this.atLineStart) process.stdout.write("\n");
      const titleSuffix = ev.title ? ` (${ev.title})` : "";
      process.stdout.write(
        `${ansi.dim}○ handoff sealed${titleSuffix}: ${ev.tokensBefore ?? "?"} -> ${ev.tokensAfter ?? "?"} tokens${ansi.reset}\n`,
      );
      this.atLineStart = true;
    }
    this.startDrafting("Thinking...");
  }

  onJobStarted(job: { id?: string; label?: string }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) process.stdout.write("\n");
    process.stdout.write(
      `${ansi.dim}▸ bg job [${job.id ?? "?"}]: ${job.label ?? "bash"}${ansi.reset}\n`,
    );
    this.atLineStart = true;
  }

  onJobFinished(job: {
    id?: string;
    label?: string;
    status?: string;
    exitCode?: number | null;
  }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) process.stdout.write("\n");
    const exit = job.exitCode !== undefined && job.exitCode !== null ? ` exit=${job.exitCode}` : "";
    process.stdout.write(
      `${ansi.dim}✓ bg job [${job.id ?? "?"}] ${job.status ?? "done"}${exit}${ansi.reset}\n`,
    );
    this.atLineStart = true;
  }

  onError(message: string): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (!this.atLineStart) {
      process.stdout.write("\n");
    }
    process.stdout.write(
      `${ansi.red}●${ansi.reset} ${ansi.boldRed}error${ansi.reset} ${message}\n`,
    );
    this.atLineStart = true;
  }

  finish(finalText?: string, opts?: { canResume?: boolean }): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(true);
    if (!this.wroteText && finalText) {
      process.stdout.write(finalText);
      this.atLineStart = finalText.endsWith("\n");
    }
    if (!this.atLineStart) {
      process.stdout.write("\n");
      this.atLineStart = true;
    }
    if (opts?.canResume) {
      process.stdout.write(
        `${ansi.dim}○ turn interrupted — type /resume to continue${ansi.reset}\n`,
      );
      this.atLineStart = true;
    }
  }

  abort(reason?: string): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
    if (reason) {
      if (!this.atLineStart) process.stdout.write("\n");
      process.stdout.write(`${ansi.dim}○ ${reason}${ansi.reset}\n`);
      this.atLineStart = true;
    }
  }

  dispose(): void {
    this.clearIdleAfterTextTimer();
    this.clearDrafting(false);
  }
}

export function formatTable(
  headers: string[],
  rows: string[][],
  alignments?: Array<"left" | "right">,
): string {
  const widths = headers.map((h, i) =>
    Math.max(displayWidth(h), ...rows.map((r) => displayWidth(r[i] ?? ""))),
  );
  const border = (l: string, m: string, r: string) =>
    `${ansi.dim}${l}${widths.map((w) => "─".repeat(w + 2)).join(m)}${r}${ansi.reset}`;
  const sep = `${ansi.dim}│${ansi.reset}`;
  const renderRow = (cols: string[], isHeader = false) =>
    `${sep}${cols
      .map((c, i) => {
        const align = isHeader ? "left" : (alignments?.[i] ?? "left");
        const padded = padDisplay(c, widths[i] ?? 0, align);
        return isHeader
          ? ` ${ansi.boldCyan}${padded}${ansi.reset} `
          : ` ${padded} `;
      })
      .join(sep)}${sep}`;

  return [
    border("╭", "┬", "╮"),
    renderRow(headers, true),
    border("├", "┼", "┤"),
    ...rows.map((r) => renderRow(r)),
    border("╰", "┴", "╯"),
  ].join("\n");
}

export function colorizeStatus(status: string, suffix = ""): string {
  const base = status.toLowerCase();
  const color =
    base === "idle" || base === "online"
      ? ansi.green
      : base === "working" || base === "waiting_ask" || base === "open"
        ? ansi.yellow
        : ansi.dim;
  return `${color}${status}${suffix}${ansi.reset}`;
}

export function formatUptime(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hrs = Math.floor(min / 60);
  return `${hrs}h ${min % 60}m`;
}

