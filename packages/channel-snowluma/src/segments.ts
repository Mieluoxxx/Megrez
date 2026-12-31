import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { h } from "@megrez/core";
import { parseSegments, type MessageSegment } from "@snowluma/sdk";
import type { Element } from "@megrez/core";

export function coerceSegments(
  message: unknown,
  rawMessage?: unknown,
): MessageSegment[] {
  if (Array.isArray(message)) {
    return message.filter(
      (s): s is MessageSegment =>
        Boolean(s) && typeof s === "object" && typeof (s as MessageSegment).type === "string",
    );
  }
  const str =
    typeof message === "string"
      ? message
      : typeof rawMessage === "string"
        ? rawMessage
        : "";
  if (!str) return [];
  return parseSegments(str) as MessageSegment[];
}

export function stripMarkdown(raw: string): string {
  return raw
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)");
}

export function chunkText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n\n", maxChars);
    if (cut < maxChars * 0.4) cut = rest.lastIndexOf("\n", maxChars);
    if (cut < maxChars * 0.4) cut = maxChars;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/**
 * Splits short/medium casual replies into natural QQ bubbles (AstrBot-style segmented reply)
 * while respecting quotes/brackets/parentheses and skipping code/lists/long answers.
 */
export function splitNaturalBubbles(
  rawText: string,
  opts: { maxCharsForSplit?: number; stripTrailingPeriod?: boolean; maxBubbles?: number } = {},
): string[] {
  const text = rawText.trim();
  if (!text) return [];
  const maxChars = opts.maxCharsForSplit ?? 240;
  const maxBubbles = opts.maxBubbles ?? 4;
  if (
    text.length > maxChars ||
    text.includes("```") ||
    /https?:\/\//i.test(text) ||
    /^\s*(?:[-*•]|\d+[.)、])\s+/m.test(text)
  ) {
    return [text];
  }

  // First split by explicit blank lines / newlines, then split long lines by sentence punctuation outside brackets/quotes
  const openToClose: Record<string, string> = {
    "“": "”",
    "「": "」",
    "『": "』",
    "（": "）",
    "(": ")",
    "[": "]",
    "【": "】",
    "《": "》",
  };
  const closeSet = new Set(Object.values(openToClose));
  const sentenceEnd = new Set(["。", "！", "？", "!", "?", "~", "～", "…"]);

  const rawParts: string[] = [];
  for (const para of text.split(/\n+/)) {
    const trimmed = para.trim();
    if (!trimmed) continue;
    let buf = "";
    const stack: string[] = [];
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      buf += ch;
      if (openToClose[ch]) {
        stack.push(openToClose[ch]!);
      } else if (closeSet.has(ch) && stack[stack.length - 1] === ch) {
        stack.pop();
      } else if (stack.length === 0 && sentenceEnd.has(ch)) {
        // Consume consecutive punctuation (e.g. "？！", "……", "~~")
        while (i + 1 < trimmed.length && sentenceEnd.has(trimmed[i + 1]!)) {
          buf += trimmed[++i]!;
        }
        const piece = buf.trim();
        if (piece) rawParts.push(piece);
        buf = "";
      }
    }
    if (buf.trim()) rawParts.push(buf.trim());
  }

  if (rawParts.length <= 1) {
    return [text];
  }

  // Merge tiny fragments (<= 4 chars) with previous bubble & cap total bubbles
  const merged: string[] = [];
  for (const p of rawParts) {
    if (merged.length > 0 && (p.length <= 4 || merged.length >= maxBubbles)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${p}`;
    } else {
      merged.push(p);
    }
  }

  if (opts.stripTrailingPeriod !== false && merged.length > 1) {
    return merged
      .map((b) => b.replace(/[。]+$/u, "").trim())
      .filter(Boolean);
  }
  return merged.filter(Boolean);
}

/** Human-like logarithmic typing delay in ms (inspired by AstrBot RespondStage). */
export function calcTypingDelayMs(text: string): number {
  const len = Math.max(1, text.trim().length);
  const baseMs = (Math.log(len + 1) / Math.log(2.6)) * 450;
  const jitterMs = Math.random() * 350;
  return Math.round(Math.min(2200, Math.max(550, baseMs + jitterMs)));
}

export function extractLocalFilePath(src: string): string | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      const p = fileURLToPath(trimmed);
      return existsSync(p) ? p : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("/") && existsSync(trimmed)) {
    return trimmed;
  }
  return null;
}

export function toOneBotFileUri(src: string): string {
  const m = src.match(/^data:[^;]+;base64,(.+)$/s);
  if (m) return `base64://${m[1]}`;
  return src;
}

export interface ConvertedOutgoingPayload {
  segments: MessageSegment[];
  /** Local files to upload via SnowLuma native stream upload (`localFile()`) */
  localMedia: Array<{
    kind: "image" | "video" | "record" | "file";
    path: string;
    name?: string;
  }>;
  /** Merged forward nodes when `<figure><message>...</message></figure>` is sent */
  forwardNodes?: Array<{
    type: "node";
    data: { name: string; uin: string; content: MessageSegment[] };
  }>;
}

export function elementsToSnowLumaPayload(
  elements: Element[],
  opts: { stripMarkdown?: boolean } = {},
): ConvertedOutgoingPayload {
  // Handle merged forward `<figure><message>...</message></figure>` (e.g. @megrez/plugin-x)
  if (elements.length === 1 && elements[0]?.type === "figure") {
    const figure = elements[0];
    const nodes: Array<{
      type: "node";
      data: { name: string; uin: string; content: MessageSegment[] };
    }> = [];
    for (const child of figure.children ?? []) {
      const inner = child.type === "message" ? child.children ?? [] : [child];
      const converted = elementsToSnowLumaPayload(inner, opts).segments;
      if (converted.length > 0) {
        nodes.push({
          type: "node",
          data: {
            name: String(child.attrs?.nickname ?? "Megrez"),
            uin: String(child.attrs?.userId ?? "10000"),
            content: converted,
          },
        });
      }
    }
    if (nodes.length > 0) {
      return { segments: [], localMedia: [], forwardNodes: nodes };
    }
  }

  const segments: MessageSegment[] = [];
  const localMedia: ConvertedOutgoingPayload["localMedia"] = [];

  const walk = (nodes: Element[]) => {
    for (const el of nodes) {
      if (!el) continue;
      if (el.type === "text") {
        const raw = String(el.attrs?.content ?? "");
        const text = opts.stripMarkdown ? stripMarkdown(raw) : raw;
        if (text) segments.push({ type: "text", data: { text } });
      } else if (el.type === "br") {
        segments.push({ type: "text", data: { text: "\n" } });
      } else if (el.type === "p") {
        walk(el.children ?? []);
        segments.push({ type: "text", data: { text: "\n" } });
      } else if (el.type === "at") {
        const qq =
          el.attrs?.id ?? (el.attrs?.type === "all" ? "all" : undefined);
        if (qq) segments.push({ type: "at", data: { qq: String(qq) } });
      } else if (el.type === "quote") {
        if (el.attrs?.id) {
          segments.push({ type: "reply", data: { id: String(el.attrs.id) } });
        }
      } else if (el.type === "img" || el.type === "image") {
        const src = String(el.attrs?.src ?? "");
        const local = extractLocalFilePath(src);
        if (local) {
          localMedia.push({ kind: "image", path: local });
        } else if (src) {
          segments.push({
            type: "image",
            data: { file: toOneBotFileUri(src) },
          });
        }
      } else if (el.type === "video") {
        const src = String(el.attrs?.src ?? "");
        const local = extractLocalFilePath(src);
        if (local) {
          localMedia.push({ kind: "video", path: local });
        } else if (src) {
          segments.push({
            type: "video",
            data: { file: toOneBotFileUri(src) },
          });
        }
      } else if (el.type === "audio") {
        const src = String(el.attrs?.src ?? "");
        const local = extractLocalFilePath(src);
        if (local) {
          localMedia.push({ kind: "record", path: local });
        } else if (src) {
          segments.push({
            type: "record",
            data: { file: toOneBotFileUri(src) },
          });
        }
      } else if (el.type === "file") {
        const src = String(el.attrs?.src ?? "");
        const local = extractLocalFilePath(src);
        if (local) {
          localMedia.push({
            kind: "file",
            path: local,
            name: el.attrs?.title ? String(el.attrs.title) : undefined,
          });
        }
      } else if (el.type === "face") {
        if (el.attrs?.id) {
          segments.push({ type: "face", data: { id: String(el.attrs.id) } });
        }
      } else if (el.type === "json" && el.attrs?.data) {
        segments.push({
          type: "json",
          data: { data: String(el.attrs.data) },
        });
      } else if (el.children?.length) {
        walk(el.children);
      }
    }
  };

  walk(elements);
  return { segments, localMedia };
}

function summarizeArkJson(raw: string): string | null {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    const meta =
      obj.meta && typeof obj.meta === "object"
        ? (obj.meta as Record<string, unknown>)
        : {};
    let title = "";
    let desc = "";
    let url = "";
    for (const val of Object.values(meta)) {
      if (!val || typeof val !== "object") continue;
      const entry = val as Record<string, unknown>;
      if (!title && typeof entry.title === "string") title = entry.title.trim();
      if (!desc && typeof entry.desc === "string") desc = entry.desc.trim();
      if (!url) {
        const candidate = entry.qqdocurl ?? entry.jumpUrl ?? entry.url;
        if (typeof candidate === "string") url = candidate.trim();
      }
    }
    const parts = [title || prompt, desc && desc !== title ? desc : "", url]
      .filter(Boolean)
      .join(" | ");
    return parts ? `[card: ${parts.slice(0, 300)}]` : null;
  } catch {
    return null;
  }
}

export function segmentsToKoishiElements(
  segments: MessageSegment[],
): {
  elements: Element[];
  replyId?: string;
  atSelf?: boolean;
  plainText: string;
} {
  const elements: Element[] = [];
  const textParts: string[] = [];
  let replyId: string | undefined;

  for (const seg of segments) {
    if (!seg || typeof seg !== "object") continue;
    const data = (seg.data ?? {}) as Record<string, unknown>;
    if (seg.type === "text") {
      const t = String(data.text ?? "");
      if (t) {
        elements.push(h.text(t));
        textParts.push(t);
      }
    } else if (seg.type === "at") {
      const qq = String(data.qq ?? "");
      if (qq === "all") {
        elements.push(h.at("all", { type: "all" }));
      } else if (qq) {
        elements.push(h.at(qq));
      }
    } else if (seg.type === "reply") {
      const id = String(data.id ?? "");
      if (id) {
        // Record replyId for `session.quote`; do NOT inject `<quote/>` into `elements[0]`
        // (putting `<quote/>` at elements[0] breaks Koishi's leading-`@` stripped parser!).
        replyId = id;
      }
    } else if (seg.type === "image") {
      const src = String(data.url ?? data.file ?? "");
      if (src) {
        elements.push(h.image(src));
        textParts.push(`[image: ${src}]`);
      }
    } else if (seg.type === "video") {
      const src = String(data.url ?? data.file ?? "");
      if (src) {
        elements.push(h.video(src));
        textParts.push("[video]");
      }
    } else if (seg.type === "record") {
      const src = String(data.url ?? data.file ?? "");
      if (src) elements.push(h.audio(src));
      elements.push(h.text("[voice]"));
      textParts.push("[voice]");
    } else if (seg.type === "face") {
      const id = String(data.id ?? "");
      if (id) {
        elements.push(h("face", { id }));
        textParts.push(`[face:${id}]`);
      }
    } else if (seg.type === "file") {
      const name = String(data.name ?? data.file ?? "file");
      const fid = data.file_id ? ` id=${String(data.file_id)}` : "";
      const marker = `[file: ${name}${fid}]`;
      elements.push(h.text(marker));
      textParts.push(marker);
    } else if (seg.type === "forward") {
      const fid = String(data.id ?? "");
      const marker = fid ? `[forward id=${fid}]` : "[forward message]";
      elements.push(h.text(marker));
      textParts.push(marker);
    } else if (seg.type === "json") {
      const raw = String(data.data ?? "");
      if (raw) {
        elements.push(h("json", { data: raw }));
        const summary = summarizeArkJson(raw);
        if (summary) {
          elements.push(h.text(summary));
          textParts.push(summary);
        }
      }
    }
  }

  return {
    elements,
    replyId,
    plainText: textParts.join("").trim(),
  };
}
