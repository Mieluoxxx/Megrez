import { type Api, GrammyError } from "grammy";

import { splitTelegramMessage } from "./format.js";

const STREAM_CHUNK_LIMIT = 3900;
const TYPING_INTERVAL_MS = 4000;

export interface TelegramStreamResponderOptions {
  api: Api;
  chatId: number | string;
  replyToMessageId?: number;
  threadId?: number;
  editIntervalMs?: number;
  showToolStatus?: boolean;
  onLog?: (msg: string) => void;
  assertConnected?: () => void;
}

export class TelegramStreamResponder {
  private readonly api: Api;
  private readonly chatId: number | string;
  private readonly replyToMessageId?: number;
  private readonly threadId?: number;
  private readonly editIntervalMs: number;
  private readonly showToolStatus: boolean;
  private readonly onLog?: (msg: string) => void;
  private readonly assertConnected?: () => void;

  private typingTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private currentMessageId: number | null = null;
  private currentText = "";
  private lastSentText = "";
  private activeTools: string[] = [];
  private rateLimitUntil = 0;
  private flushQueue: Promise<void> = Promise.resolve();
  private finished = false;

  constructor(opts: TelegramStreamResponderOptions) {
    this.api = opts.api;
    this.chatId = opts.chatId;
    this.replyToMessageId = opts.replyToMessageId;
    this.threadId = opts.threadId;
    this.editIntervalMs = opts.editIntervalMs ?? 700;
    this.showToolStatus = opts.showToolStatus ?? true;
    this.onLog = opts.onLog;
    this.assertConnected = opts.assertConnected;

    this.startTypingHeartbeat();
  }

  private startTypingHeartbeat(): void {
    void this.sendTypingOnce();
    this.typingTimer = setInterval(() => {
      if (this.finished || this.currentMessageId !== null) {
        this.stopTypingHeartbeat();
        return;
      }
      void this.sendTypingOnce();
    }, TYPING_INTERVAL_MS);
  }

  private stopTypingHeartbeat(): void {
    if (this.typingTimer) {
      clearInterval(this.typingTimer);
      this.typingTimer = null;
    }
  }

  private async sendTypingOnce(): Promise<void> {
    try {
      this.assertConnected?.();
      await this.api.sendChatAction(
        this.chatId,
        "typing",
        this.threadId !== undefined
          ? { message_thread_id: this.threadId }
          : undefined,
      );
    } catch (err) {
      this.onLog?.(`[telegram] sendChatAction failed: ${String(err)}`);
    }
  }

  appendText(delta: string): void {
    if (this.finished || !delta) return;
    this.currentText += delta;
    this.scheduleFlush();
  }

  onToolCall(name: string): void {
    if (this.finished || !this.showToolStatus) return;
    if (!this.activeTools.includes(name)) {
      this.activeTools.push(name);
    }
    this.scheduleFlush();
  }

  onToolResult(name: string): void {
    if (this.finished || !this.showToolStatus) return;
    this.activeTools = this.activeTools.filter((t) => t !== name);
    this.scheduleFlush();
  }

  private composePreview(): string {
    if (this.currentText.trim().length > 0) {
      if (this.activeTools.length > 0 && this.showToolStatus) {
        const suffix = `\n\n[running: ${this.activeTools.join(", ")}]`;
        if (this.currentText.length + suffix.length <= STREAM_CHUNK_LIMIT) {
          return this.currentText + suffix;
        }
      }
      return this.currentText;
    }
    if (this.activeTools.length > 0 && this.showToolStatus) {
      return `Running tools: ${this.activeTools.join(", ")}...`;
    }
    return "";
  }

  private scheduleFlush(): void {
    if (this.finished || this.flushTimer) return;
    const waitMs = Math.max(0, this.rateLimitUntil - Date.now());
    const delay = Math.max(this.editIntervalMs, waitMs);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.enqueueFlush(false);
    }, delay);
  }

  private enqueueFlush(force: boolean): Promise<void> {
    this.flushQueue = this.flushQueue.then(() => this.flushInternal(force));
    return this.flushQueue;
  }

  private async flushInternal(force: boolean): Promise<void> {
    if (!force && Date.now() < this.rateLimitUntil) {
      return;
    }
    const text = this.composePreview();
    if (!text) return;

    if (text.length > STREAM_CHUNK_LIMIT) {
      const splitIdx = text.lastIndexOf("\n\n", STREAM_CHUNK_LIMIT);
      const cut = splitIdx > STREAM_CHUNK_LIMIT * 0.4 ? splitIdx + 2 : STREAM_CHUNK_LIMIT;
      const head = text.slice(0, cut);
      const tail = this.currentText.slice(cut);

      await this.upsertCurrentMessage(head);
      this.currentMessageId = null;
      this.lastSentText = "";
      this.currentText = tail;
      if (tail.trim().length > 0) {
        await this.upsertCurrentMessage(tail);
      }
      return;
    }

    await this.upsertCurrentMessage(text);
  }

  private async upsertCurrentMessage(text: string): Promise<boolean> {
    const normalized = text.trimEnd();
    if (!normalized || normalized === this.lastSentText) return true;

    try {
      this.assertConnected?.();
      if (this.currentMessageId === null) {
        this.stopTypingHeartbeat();
        const sent = await this.api.sendMessage(this.chatId, normalized, {
          ...(this.threadId !== undefined
            ? { message_thread_id: this.threadId }
            : {}),
          ...(this.replyToMessageId !== undefined
            ? {
                reply_parameters: {
                  message_id: this.replyToMessageId,
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        });
        this.currentMessageId = sent.message_id;
        this.lastSentText = normalized;
      } else {
        await this.api.editMessageText(
          this.chatId,
          this.currentMessageId,
          normalized,
        );
        this.lastSentText = normalized;
      }
      return true;
    } catch (err) {
      if (
        err instanceof GrammyError &&
        err.description.toLowerCase().includes("message is not modified")
      ) {
        return true;
      }
      this.handleTelegramApiError(err);
      return false;
    }
  }

  private handleTelegramApiError(err: unknown): void {
    if (err instanceof GrammyError) {
      if (err.description.toLowerCase().includes("message is not modified")) {
        return;
      }
      if (err.error_code === 429) {
        const retryAfter = err.parameters?.retry_after ?? 3;
        this.rateLimitUntil = Date.now() + retryAfter * 1000;
        this.onLog?.(`[telegram] rate limited, pausing edits for ${retryAfter}s`);
        return;
      }
    }
    this.onLog?.(`[telegram] message update failed: ${String(err)}`);
  }

  async finish(finalText: string): Promise<boolean> {
    if (this.finished) return false;
    this.finished = true;
    this.stopTypingHeartbeat();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    await this.flushQueue;

    const cleanFinal = finalText.trim() || this.currentText.trim();
    if (!cleanFinal) return false;

    const chunks = splitTelegramMessage(cleanFinal, 4000);
    if (chunks.length === 0) return false;
    let delivered = true;

    if (this.currentMessageId !== null) {
      if (!(await this.upsertCurrentMessage(chunks[0]!))) delivered = false;
      for (let i = 1; i < chunks.length; i++) {
        this.currentMessageId = null;
        this.lastSentText = "";
        if (!(await this.upsertCurrentMessage(chunks[i]!))) delivered = false;
      }
      return delivered;
    }

    for (const chunk of chunks) {
      this.currentMessageId = null;
      this.lastSentText = "";
      if (!(await this.upsertCurrentMessage(chunk))) delivered = false;
    }
    return delivered;
  }

  async sendTextDirect(text: string): Promise<boolean> {
    this.stopTypingHeartbeat();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.finished = true;
    await this.flushQueue;

    let delivered = true;
    const chunks = splitTelegramMessage(text.trim(), 4000);
    for (const chunk of chunks) {
      this.currentMessageId = null;
      this.lastSentText = "";
      if (!(await this.upsertCurrentMessage(chunk))) delivered = false;
    }
    return delivered;
  }

  async sendError(message: string): Promise<void> {
    await this.sendTextDirect(`Error: ${message}`);
  }
}
