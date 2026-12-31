import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ImageAttachment } from "@mizar/sdk";
import { expandHomePath } from "@megrez/core";

import { ansi, truncateDisplay } from "./ui.js";

// ── CLI Image Attachment Helpers (auto-detect pasted/dragged paths & /paste clipboard) ──

export interface CliImageAttachment extends ImageAttachment {
  label: string;
  sizeBytes: number;
}

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export const MAX_CLI_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_CLI_IMAGES_PER_TURN = 6;

export function detectImageMime(buf: Buffer, fallbackExt?: string): string | null {
  if (
    buf.length >= 4 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (fallbackExt) {
    return IMAGE_EXT_TO_MIME[fallbackExt.toLowerCase()] ?? null;
  }
  return null;
}

export function unquoteShellPath(raw: string): string {
  let s = raw.trim();
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    s = s.slice(1, -1);
  } else {
    s = s.replace(/\\([ ()'"\\])/g, "$1");
  }
  if (s.startsWith("file://")) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = decodeURIComponent(s.slice("file://".length));
    }
  }
  return s;
}

export function loadLocalImageAttachment(rawToken: string): CliImageAttachment | null {
  const unquoted = unquoteShellPath(rawToken);
  if (!unquoted) return null;
  const ext = path.extname(unquoted).toLowerCase();
  if (!(ext in IMAGE_EXT_TO_MIME)) return null;
  if (
    !unquoted.startsWith("/") &&
    !unquoted.startsWith("~/") &&
    !unquoted.startsWith("./") &&
    !unquoted.startsWith("../")
  ) {
    return null;
  }
  const resolved = path.resolve(expandHomePath(unquoted));
  if (!existsSync(resolved)) return null;
  try {
    const st = statSync(resolved);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CLI_IMAGE_BYTES) return null;
    const buf = readFileSync(resolved);
    const mediaType = detectImageMime(buf, ext) ?? IMAGE_EXT_TO_MIME[ext]!;
    return {
      mediaType,
      data: buf.toString("base64"),
      label: path.basename(resolved),
      sizeBytes: buf.length,
    };
  } catch {
    return null;
  }
}

export function extractInlineImages(rawLine: string): {
  text: string;
  images: CliImageAttachment[];
} {
  const images: CliImageAttachment[] = [];
  const tokenRe = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|(?:\\.|[^\s])+/g;
  const removeSpans: Array<[number, number]> = [];

  for (const m of rawLine.matchAll(tokenRe)) {
    if (images.length >= MAX_CLI_IMAGES_PER_TURN) break;
    const token = m[0];
    const idx = m.index ?? -1;
    if (idx < 0) continue;
    const loaded = loadLocalImageAttachment(token);
    if (loaded) {
      images.push(loaded);
      removeSpans.push([idx, idx + token.length]);
    }
  }

  if (removeSpans.length === 0) {
    return { text: rawLine.trim(), images: [] };
  }

  let rebuilt = "";
  let cursor = 0;
  for (const [start, end] of removeSpans) {
    rebuilt += rawLine.slice(cursor, start);
    cursor = end;
  }
  rebuilt += rawLine.slice(cursor);
  return {
    text: rebuilt.replace(/\s{2,}/g, " ").trim(),
    images,
  };
}

export function readClipboardImage(): CliImageAttachment | null {
  const candidates: Array<{ cmd: string; args: string[] }> = [
    { cmd: "wl-paste", args: ["--no-newline", "--type", "image/png"] },
    { cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] },
    { cmd: "pngpaste", args: ["-"] },
  ];
  for (const c of candidates) {
    const res = spawnSync(c.cmd, c.args, {
      timeout: 1500,
      maxBuffer: MAX_CLI_IMAGE_BYTES + 1024,
    });
    if (res.status === 0 && res.stdout && res.stdout.length > 0) {
      const buf = Buffer.isBuffer(res.stdout)
        ? res.stdout
        : Buffer.from(res.stdout);
      const mime = detectImageMime(buf);
      if (mime && buf.length <= MAX_CLI_IMAGE_BYTES) {
        return {
          mediaType: mime,
          data: buf.toString("base64"),
          label: `clipboard.${mime.split("/")[1] ?? "png"}`,
          sizeBytes: buf.length,
        };
      }
    }
  }
  return null;
}

export function formatBytesKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

export function formatImageBadge(images: CliImageAttachment[], prefix = ""): string {
  const totalBytes = images.reduce((acc, i) => acc + i.sizeBytes, 0);
  const countLabel =
    images.length === 1 ? "1 Image" : `${images.length} Images`;
  const names = images
    .slice(0, 2)
    .map((i) => truncateDisplay(i.label, 28))
    .join(", ");
  const more = images.length > 2 ? ` +${images.length - 2}` : "";
  return `${ansi.cyan}📎${ansi.reset} ${ansi.dim}${prefix}${countLabel} (${formatBytesKb(totalBytes)} · ${names}${more})${ansi.reset}`;
}

