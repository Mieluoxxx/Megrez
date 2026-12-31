import dns from "node:dns/promises";
import net from "node:net";

import { Readability } from "@mozilla/readability";
import ipaddr from "ipaddr.js";
import type { Context } from "cordis";
import { parseHTML } from "linkedom";

import { TtlCache } from "./cache.js";

export interface WebFetchToolOptions {
  cacheTtlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
}

const FAKE_IP_CIDR = ipaddr.parseCIDR("198.18.0.0/15");
const NAT64_CIDR = ipaddr.parseCIDR("64:ff9b::/96");

function isBlockedIp(rawIp: string): boolean {
  const normalized = rawIp.toLowerCase().replace(/^\[|\]$/g, "");
  try {
    const parsed = ipaddr.process(normalized);
    if (parsed.kind() === "ipv4") {
      // Allow RFC 2544 benchmark / Clash TUN Fake-IP (198.18.0.0/15) so local proxy DNS works.
      if (parsed.match(FAKE_IP_CIDR)) return false;
      return parsed.range() !== "unicast";
    }
    if (parsed.match(NAT64_CIDR)) {
      const bytes = parsed.toByteArray();
      const embeddedV4 = ipaddr.fromByteArray(bytes.slice(12));
      if (embeddedV4.kind() === "ipv4" && embeddedV4.match(FAKE_IP_CIDR)) {
        return false;
      }
      return embeddedV4.range() !== "unicast";
    }
    return parsed.range() !== "unicast";
  } catch {
    return true;
  }
}

async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}". Only http/https are allowed.`);
  }
  const bareHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (
    !bareHost ||
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost.endsWith(".internal")
  ) {
    throw new Error(`Blocked local/internal host "${bareHost}".`);
  }
  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      throw new Error(`Blocked private or loopback IP "${bareHost}".`);
    }
    return parsed;
  }
  const records = await dns.lookup(bareHost, { all: true });
  if (!records.length) {
    throw new Error(`DNS resolution failed for "${bareHost}".`);
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Blocked private/internal IP resolution (${rec.address}) for "${bareHost}".`);
    }
  }
  return parsed;
}

function htmlToReadableText(html: string): { title: string; text: string } {
  const { document } = parseHTML(html);
  const fallbackTitle = (document.title ?? "").replace(/\s+/g, " ").trim();

  try {
    const reader = new Readability(document as unknown as Document);
    const article = reader.parse();
    if (article?.textContent?.trim()) {
      const text = article.textContent
        .split(/\r?\n/)
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter(Boolean)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n");
      return {
        title: (article.title ?? fallbackTitle).replace(/\s+/g, " ").trim(),
        text,
      };
    }
  } catch {
    // Fall back to plain DOM textContent below.
  }

  for (const el of document.querySelectorAll("script,style,noscript,svg")) {
    el.remove();
  }
  const text = (document.body?.textContent ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return { title: fallbackTitle, text };
}

async function readBodyBounded(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return (await res.text()).slice(0, maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export async function registerWebFetchTool(
  ctx: Context,
  opts: WebFetchToolOptions = {},
): Promise<void> {
  const cache = new TtlCache<string>(opts.cacheTtlMs ?? 15 * 60 * 1000, 120);
  const timeoutMs = Math.max(3_000, opts.timeoutMs ?? 12_000);
  const maxBytes = Math.max(64 * 1024, opts.maxBytes ?? 1_500_000);

  await ctx.agentTools.registerTool(
    {
      name: "web_fetch",
      capability: "general",
      description:
        "Fetch and read a public web page (documentation, blog post, raw text, JSON, or RSS) with strict SSRF protection and Readability extraction. For GitHub repositories prefer `github_inspect`.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Public http/https URL to fetch.",
          },
          max_chars: {
            type: "number",
            description: "Max output characters (default 8000, max 16000).",
          },
        },
        required: ["url"],
      },
      execute: async (args) => {
        const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
        if (!rawUrl) {
          return { text: "Missing `url` parameter.", isError: true };
        }
        const maxChars = Math.min(Math.max(Number(args.max_chars) || 8_000, 500), 16_000);
        const cacheKey = `web:${rawUrl}:${maxChars}`;
        const cached = cache.get(cacheKey);
        if (cached) return { text: cached };

        try {
          let currentUrl = (await assertSafePublicUrl(rawUrl)).toString();
          let res: Response | null = null;
          for (let hop = 0; hop < 5; hop++) {
            const r = await fetch(currentUrl, {
              method: "GET",
              headers: {
                "user-agent": "Megrez-WebResearch/0.1 (+https://github.com)",
                accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.5",
              },
              redirect: "manual",
              signal: AbortSignal.timeout(timeoutMs),
            });
            if (r.status >= 300 && r.status < 400) {
              const loc = r.headers.get("location");
              if (!loc) {
                res = r;
                break;
              }
              await r.body?.cancel().catch(() => undefined);
              const nextUrl = new URL(loc, currentUrl).toString();
              currentUrl = (await assertSafePublicUrl(nextUrl)).toString();
              continue;
            }
            res = r;
            break;
          }
          if (!res) {
            return { text: "Too many redirects.", isError: true };
          }
          const ct = (res.headers.get("content-type") ?? "").toLowerCase();
          if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            const cf = res.headers.get("cf-mitigated");
            const extra = cf ? ` (Cloudflare ${cf})` : "";
            return {
              text: `HTTP ${res.status}${extra} fetching ${currentUrl}.`,
              isError: true,
            };
          }
          if (
            ct &&
            !ct.includes("text/") &&
            !ct.includes("json") &&
            !ct.includes("xml") &&
            !ct.includes("javascript")
          ) {
            await res.body?.cancel().catch(() => undefined);
            return {
              text: `Unsupported binary content-type "${ct}" at ${currentUrl}.`,
              isError: true,
            };
          }
          const rawBody = await readBodyBounded(res, maxBytes);
          let title = "";
          let bodyText = rawBody.trim();
          if (ct.includes("html")) {
            const parsed = htmlToReadableText(rawBody);
            title = parsed.title;
            bodyText = parsed.text;
          }
          if (bodyText.length > maxChars) {
            bodyText = `${bodyText.slice(0, maxChars)}\n\n...[truncated ${bodyText.length - maxChars} chars]`;
          }
          const header = [
            `URL: ${currentUrl}`,
            ...(title ? [`Title: ${title}`] : []),
          ].join("\n");
          const out = `${header}\n\n${bodyText || "(empty page)"}`;
          cache.set(cacheKey, out);
          return { text: out };
        } catch (err) {
          return {
            text: `web_fetch failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      },
    },
    ctx,
  );
}
