import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { atomicWriteUtf8 } from "./storage/atomic-text.js";

export type MemoryScope = "global" | "bot" | "channel";

const CANONICAL_MEMORY_SCOPES = new Set<MemoryScope>(["global", "bot", "channel"]);

export function assertMemoryScope(value: unknown): MemoryScope {
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (CANONICAL_MEMORY_SCOPES.has(s as MemoryScope)) return s as MemoryScope;
  }
  throw new Error(
    `Unsupported memory scope "${String(value)}". Use "global", "bot", or "channel".`,
  );
}

export function dmMemoryChannelId(botId: string, userId: string): string {
  return `dm:${botId}:${userId}`;
}

export function isOwnerMemoryTargetId(userId?: string | null): boolean {
  const id = userId?.trim();
  if (!id) return false;
  return id === "owner" || id.startsWith("owner:");
}

export function isWorkMemoryTargetId(userId?: string | null): boolean {
  const id = userId?.trim();
  return Boolean(id && id.startsWith("work:"));
}

export function parseDelegatedWorkContext(ctx: {
  delegatedWorkId?: unknown;
  delegatedAttemptId?: unknown;
  lifelineKey?: unknown;
}): { state: "none" } | { state: "valid"; workId: string; attemptId: string; workKey: string } | { state: "invalid" } {
  const workId = typeof ctx.delegatedWorkId === "string" ? ctx.delegatedWorkId.trim() : "";
  const attemptId = typeof ctx.delegatedAttemptId === "string" ? ctx.delegatedAttemptId.trim() : "";
  const lifelineKey = typeof ctx.lifelineKey === "string" ? ctx.lifelineKey.trim() : "";
  const workLifeline = lifelineKey.startsWith("work:");
  if (!workId && !attemptId && !workLifeline) return { state: "none" };
  if (!workId || !attemptId || lifelineKey !== `work:${workId}`) return { state: "invalid" };
  return { state: "valid", workId, attemptId, workKey: lifelineKey };
}

export function memorySessionKey(sessionId: string, subjectKey: string): string {
  return `${sessionId.length}:${sessionId}|${subjectKey}`;
}

export function resolveMemorySubjectKey(ctx: {
  botId?: string;
  userId?: string;
  roomId?: string;
  isGroup: boolean;
}): string {
  return JSON.stringify(
    resolveVisibleMemoryTargets(ctx).map((target) => [target.scope, target.targetId ?? ""]),
  );
}

export function resolveVisibleMemoryTargets(ctx: {
  botId?: string;
  userId?: string;
  roomId?: string;
  isGroup: boolean;
}): Array<{ scope: MemoryScope; targetId?: string }> {
  const botId = ctx.botId?.trim();
  if (ctx.isGroup) {
    const roomId = ctx.roomId?.trim();
    if (!roomId || roomId.startsWith("fed:")) return [];
    return [{ scope: "channel", targetId: roomId }];
  }
  const userId = ctx.userId?.trim();
  if (userId && isWorkMemoryTargetId(userId)) {
    if (!botId) return [];
    return [{ scope: "channel", targetId: dmMemoryChannelId(botId, userId) }];
  }
  if (userId && isOwnerMemoryTargetId(userId)) {
    const targets: Array<{ scope: MemoryScope; targetId?: string }> = [{ scope: "global" }];
    if (botId) {
      targets.push({ scope: "bot", targetId: botId });
      targets.push({ scope: "channel", targetId: dmMemoryChannelId(botId, userId) });
    }
    return targets;
  }
  if (userId) {
    if (!botId) return [];
    return [{ scope: "channel", targetId: dmMemoryChannelId(botId, userId) }];
  }
  return [];
}

export const MEMORY_LIMITS = {
  entry: 300,
  main: 4_000,
  topic: 16_000,
  topics: 200,
} as const;

export interface MemoryEntry {
  text: string;
  meta: Record<string, string>;
  rawLine: string;
}

export interface MemoryScopeSnapshot {
  scope: MemoryScope;
  targetId?: string;
  topic?: string;
  filePath: string;
  entries: MemoryEntry[];
  topics: string[];
  raw: string;
}

export interface MemoryPanelEntry {
  scope: MemoryScope;
  targetId?: string;
  topic?: string;
  text: string;
  meta: Record<string, string>;
  rawLine: string;
}

export interface MemoryKbFile {
  scope: MemoryScope;
  targetId?: string;
  topic?: string;
  fileName: string;
  filePath: string;
  entries: number;
  sizeBytes: number;
  mtimeMs: number;
}

export interface MemoryKnowledgeBase {
  rootDir: string;
  totalEntries: number;
  totalFiles: number;
  totalBytes: number;
  files: MemoryKbFile[];
  entries: MemoryPanelEntry[];
}

export interface MemoryScopeSummary {
  scope: MemoryScope;
  targetId?: string;
  mainCount: number;
  topics: Array<{ name: string; count: number }>;
  totalEntries: number;
}

const MAIN_FILE = "MEMORY.md";
const EMPTY_MAIN = "# Memory\n\n## Index\n";
const INDEX_HEADING = /^##\s+index\s*$/i;
const ANY_HEADING = /^#{1,6}\s/;
const META_SUFFIX =
  /\s*\[([A-Za-z][\w-]*:[^\];]*(?:;\s*[A-Za-z][\w-]*:[^\];]*)*)\]\s*$/;

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/,
];

function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

export function sanitizeMemoryTargetId(raw: string): string {
  const cleaned = String(raw ?? "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid memory target id: "${raw}"`);
  }
  if (/^[A-Za-z0-9._-]+$/.test(cleaned)) return cleaned;
  return `~${Buffer.from(cleaned, "utf8").toString("base64url")}`;
}

export function decodeMemoryTargetId(raw: string): string {
  if (!raw.startsWith("~")) return raw;
  try {
    const decoded = Buffer.from(raw.slice(1), "base64url").toString("utf8");
    return decoded.length > 0 ? decoded : raw;
  } catch {
    return raw;
  }
}

export function canonicalizeRoomId(raw: string): string {
  return String(raw ?? "").trim();
}

function sanitizeId(raw: string): string {
  return sanitizeMemoryTargetId(raw);
}

export function cleanMemoryTopic(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .replace(/^\[\[|\]\]$/g, "")
    .replace(/\.md$/i, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  if (!cleaned || cleaned === "memory") return undefined;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,47}$/u.test(cleaned)) {
    throw new Error(`Invalid memory topic name: "${raw}"`);
  }
  return cleaned;
}

function splitMeta(body: string): { text: string; meta: Record<string, string> } {
  const match = META_SUFFIX.exec(body);
  if (!match) return { text: body.trim(), meta: {} };
  const meta: Record<string, string> = {};
  for (const pair of match[1]!.split(";")) {
    const idx = pair.indexOf(":");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim().toLowerCase();
    const val = pair.slice(idx + 1).trim();
    if (key && val) meta[key] = val;
  }
  return { text: body.slice(0, match.index).trim(), meta };
}

function cleanEntryText(raw: string): string {
  const collapsed = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:[-*•]\s+)+/, "");
  return splitMeta(collapsed).text;
}

function formatMetaValue(val: string): string {
  return val.replace(/[;[\]\n]/g, " ").replace(/\s+/g, " ").trim();
}

function formatEntryLine(text: string, meta: Record<string, string>): string {
  const pairs = Object.entries(meta)
    .map(([k, v]) => [k, formatMetaValue(v)] as const)
    .filter(([, v]) => v.length > 0)
    .map(([k, v]) => `${k}: ${v}`);
  return `- ${text}${pairs.length > 0 ? ` [${pairs.join("; ")}]` : ""}`;
}

function parseMemoryFile(content: string): {
  lines: string[];
  entries: MemoryEntry[];
  topics: string[];
} {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
    lines.pop();
  }
  const entries: MemoryEntry[] = [];
  const topics: string[] = [];
  let inIndex = false;

  for (const line of lines) {
    if (ANY_HEADING.test(line)) {
      inIndex = INDEX_HEADING.test(line.trim());
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (!bullet) continue;
    if (inIndex) {
      for (const m of bullet[1]!.matchAll(/\[\[([^\]]+)\]\]/g)) {
        const topic = m[1]?.trim();
        if (topic && !topics.includes(topic)) topics.push(topic);
      }
      continue;
    }
    const { text, meta } = splitMeta(bullet[1]!);
    if (text) {
      entries.push({ text, meta, rawLine: line });
    }
  }

  return { lines, entries, topics };
}

function insertEntryIntoLines(lines: string[], entryLine: string): string[] {
  const indexHeadingIdx = lines.findIndex((l) => INDEX_HEADING.test(l.trim()));
  const end = indexHeadingIdx === -1 ? lines.length : indexHeadingIdx;
  let at = end;
  while (at > 0 && lines[at - 1]!.trim() === "") at -= 1;
  const head = lines.slice(0, at);
  if (head.length > 0 && ANY_HEADING.test(head[head.length - 1]!)) {
    head.push("");
  }
  const tail = lines.slice(end);
  return [...head, entryLine, ...(tail.length > 0 ? ["", ...tail] : [])];
}

function ensureTopicLinkInMain(lines: string[], topic: string): string[] {
  const parsed = parseMemoryFile(lines.join("\n"));
  if (parsed.topics.includes(topic)) return lines;
  const next = [...lines];
  let idx = next.findIndex((l) => INDEX_HEADING.test(l.trim()));
  if (idx === -1) {
    if (next.length > 0) next.push("");
    next.push("## Index");
    idx = next.length - 1;
  }
  let end = next.findIndex((l, pos) => pos > idx && ANY_HEADING.test(l));
  if (end === -1) end = next.length;
  let at = end;
  while (at > idx + 1 && next[at - 1]!.trim() === "") at -= 1;
  next.splice(at, 0, `- [[${topic}]]`);
  return next;
}

export class MemoryStore {
  readonly rootDir: string;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly sessionSnapshots = new Map<string, string>();

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private scopeDir(scope: MemoryScope, targetId?: string): string {
    const canonical = assertMemoryScope(scope);
    if (canonical === "global") {
      return path.join(this.rootDir, "team");
    }
    if (!targetId) {
      throw new Error(`Memory scope "${canonical}" requires targetId`);
    }
    const folder = canonical === "bot" ? "bots" : "rooms";
    return path.join(this.rootDir, folder, sanitizeId(targetId));
  }

  private filePathFor(
    scope: MemoryScope,
    targetId?: string,
    topic?: string,
  ): { dir: string; filePath: string; topicName?: string } {
    const dir = this.scopeDir(scope, targetId);
    const topicName = cleanMemoryTopic(topic);
    const fileName = topicName ? `${topicName}.md` : MAIN_FILE;
    return { dir, filePath: path.join(dir, fileName), topicName };
  }

  private listTopicNames(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md") && f !== MAIN_FILE)
      .map((f) => f.slice(0, -3))
      .sort();
  }

  private enqueue<T>(fn: () => T): Promise<T> {
    const run = this.writeQueue.then(() => fn());
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  readScope(
    scope: MemoryScope,
    targetId?: string,
    topic?: string,
  ): MemoryScopeSnapshot {
    const { dir, filePath, topicName } = this.filePathFor(scope, targetId, topic);
    const topics = this.listTopicNames(dir);
    if (!existsSync(filePath)) {
      return {
        scope,
        targetId,
        topic: topicName,
        filePath,
        entries: [],
        topics,
        raw: "",
      };
    }
    const raw = readFileSync(filePath, "utf8");
    const parsed = parseMemoryFile(raw);
    const mergedTopics = Array.from(new Set([...topics, ...parsed.topics])).sort();
    return {
      scope,
      targetId,
      topic: topicName,
      filePath,
      entries: parsed.entries,
      topics: mergedTopics,
      raw,
    };
  }

  private addLineInternal(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    text: string;
    meta: Record<string, string>;
  }): { inserted: boolean; filePath: string; entryLine: string; topic?: string } {
    const text = cleanEntryText(opts.text);
    if (!text) {
      throw new Error("Memory entry text cannot be empty");
    }
    if (text.length > MEMORY_LIMITS.entry) {
      throw new Error(
        `Memory entry exceeds ${MEMORY_LIMITS.entry} characters (got ${text.length})`,
      );
    }
    if (looksLikeSecret(text)) {
      throw new Error("Refused to store potential secret/credential in memory");
    }

    const { dir, filePath, topicName } = this.filePathFor(
      opts.scope,
      opts.targetId,
      opts.topic,
    );
    const existingTopics = this.listTopicNames(dir);
    if (
      topicName &&
      !existingTopics.includes(topicName) &&
      existingTopics.length >= MEMORY_LIMITS.topics
    ) {
      throw new Error(`Topic limit (${MEMORY_LIMITS.topics}) reached`);
    }

    const entryLine = formatEntryLine(text, opts.meta);
    const defaultHeader = topicName ? `# ${topicName}\n` : EMPTY_MAIN;
    const raw = existsSync(filePath)
      ? readFileSync(filePath, "utf8")
      : defaultHeader;
    const parsed = parseMemoryFile(raw);

    if (parsed.entries.some((e) => e.text === text)) {
      return { inserted: false, filePath, entryLine, topic: topicName };
    }

    const nextLines = insertEntryIntoLines(parsed.lines, entryLine);
    const nextContent = `${nextLines.join("\n")}\n`;
    const maxChars = topicName ? MEMORY_LIMITS.topic : MEMORY_LIMITS.main;
    if (nextContent.length > maxChars) {
      throw new Error(
        `${topicName ? `Topic "${topicName}"` : "MEMORY.md"} exceeds ${maxChars} characters limit`,
      );
    }

    atomicWriteUtf8(filePath, nextContent);

    if (topicName) {
      const mainPath = path.join(dir, MAIN_FILE);
      const mainRaw = existsSync(mainPath)
        ? readFileSync(mainPath, "utf8")
        : EMPTY_MAIN;
      const mainParsed = parseMemoryFile(mainRaw);
      const linkedLines = ensureTopicLinkInMain(mainParsed.lines, topicName);
      const linkedContent = `${linkedLines.join("\n")}\n`;
      if (linkedContent !== mainRaw) {
        atomicWriteUtf8(mainPath, linkedContent);
      }
    }

    return { inserted: true, filePath, entryLine, topic: topicName };
  }

  private removeExactLineInternal(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    text: string;
  }): { removedLine: string | null; filePath: string; topic?: string } {
    const { filePath, topicName } = this.filePathFor(
      opts.scope,
      opts.targetId,
      opts.topic,
    );
    if (!existsSync(filePath)) {
      return { removedLine: null, filePath, topic: topicName };
    }
    const targetText = cleanEntryText(opts.text);
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
      lines.pop();
    }

    let removedLine: string | null = null;
    const kept: string[] = [];
    let inIndex = false;
    for (const line of lines) {
      if (ANY_HEADING.test(line)) {
        inIndex = INDEX_HEADING.test(line.trim());
        kept.push(line);
        continue;
      }
      if (!inIndex && removedLine === null) {
        const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
        if (bullet) {
          const { text } = splitMeta(bullet[1]!);
          if (text === targetText || line === opts.text) {
            removedLine = line;
            continue;
          }
        }
      }
      kept.push(line);
    }

    if (removedLine === null) {
      return { removedLine: null, filePath, topic: topicName };
    }

    atomicWriteUtf8(filePath, `${kept.join("\n")}\n`);
    return { removedLine, filePath, topic: topicName };
  }

  private replaceExactLineInternal(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    oldText: string;
    newText: string;
    source?: string;
  }): {
    oldLine: string;
    newLine: string;
    filePath: string;
    topic?: string;
  } {
    const cleanNew = cleanEntryText(opts.newText);
    if (!cleanNew) {
      throw new Error("Memory entry text cannot be empty");
    }
    if (cleanNew.length > MEMORY_LIMITS.entry) {
      throw new Error(
        `Memory entry exceeds ${MEMORY_LIMITS.entry} characters (got ${cleanNew.length})`,
      );
    }
    if (looksLikeSecret(cleanNew)) {
      throw new Error("Refused to store potential secret/credential in memory");
    }

    const { filePath, topicName } = this.filePathFor(
      opts.scope,
      opts.targetId,
      opts.topic,
    );
    if (!existsSync(filePath)) {
      throw new Error("Memory entry not found");
    }

    const targetOld = cleanEntryText(opts.oldText);
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
      lines.pop();
    }

    let oldLine = "";
    let newLine = "";
    let inIndex = false;
    const nextLines: string[] = [];

    for (const line of lines) {
      if (ANY_HEADING.test(line)) {
        inIndex = INDEX_HEADING.test(line.trim());
        nextLines.push(line);
        continue;
      }
      if (!inIndex && !oldLine) {
        const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
        if (bullet) {
          const parsed = splitMeta(bullet[1]!);
          if (parsed.text === targetOld || line === opts.oldText) {
            const nextMeta: Record<string, string> = {
              ...parsed.meta,
              ...(opts.source ? { source: opts.source } : {}),
              ...(parsed.meta.added
                ? {}
                : { added: new Date().toISOString().slice(0, 10) }),
            };
            oldLine = line;
            newLine = formatEntryLine(cleanNew, nextMeta);
            nextLines.push(newLine);
            continue;
          }
        }
      }
      nextLines.push(line);
    }

    if (!oldLine) {
      throw new Error("Matching memory entry not found");
    }

    const nextContent = `${nextLines.join("\n")}\n`;
    const maxChars = topicName ? MEMORY_LIMITS.topic : MEMORY_LIMITS.main;
    if (nextContent.length > maxChars) {
      throw new Error(
        `${topicName ? `Topic "${topicName}"` : "MEMORY.md"} exceeds ${maxChars} characters limit`,
      );
    }

    atomicWriteUtf8(filePath, nextContent);
    return { oldLine, newLine, filePath, topic: topicName };
  }

  async remember(opts: {
    scope: MemoryScope;
    targetId?: string;
    text: string;
    topic?: string;
    tags?: string[];
    source: string;
    actor: string;
    pinned?: boolean;
    until?: string;
  }): Promise<{ filePath: string; entryLine: string; topic?: string }> {
    return this.enqueue(() => {
      const dateStr = new Date().toISOString().slice(0, 10);
      const meta: Record<string, string> = { source: opts.source, added: dateStr };
      const cleanTags = Array.isArray(opts.tags)
        ? Array.from(new Set(opts.tags.map((t) => String(t ?? "").trim().replace(/^#+/, "").toLowerCase()).filter(Boolean))).slice(0, 8)
        : [];
      if (cleanTags.length > 0) meta.tags = cleanTags.join(", ");
      if (opts.until?.trim()) meta.until = opts.until.trim();
      if (opts.pinned) meta.pinned = "user";
      const res = this.addLineInternal({
        scope: opts.scope,
        targetId: opts.targetId,
        topic: opts.topic,
        text: opts.text,
        meta,
      });
      return {
        filePath: res.filePath,
        entryLine: res.entryLine,
        topic: res.topic,
      };
    });
  }

  async forget(opts: {
    scope: MemoryScope;
    targetId?: string;
    query: string;
    topic?: string;
    actor: string;
  }): Promise<{ removed: string[]; filePath: string }> {
    return this.enqueue(() => {
      const needle = opts.query.trim().toLowerCase();
      if (!needle) {
        throw new Error("Forget query cannot be empty");
      }
      const { filePath, topicName } = this.filePathFor(
        opts.scope,
        opts.targetId,
        opts.topic,
      );
      if (!existsSync(filePath)) {
        return { removed: [], filePath };
      }
      const raw = readFileSync(filePath, "utf8");
      const lines = raw.replace(/\r\n?/g, "\n").split("\n");
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") {
        lines.pop();
      }

      const removed: string[] = [];
      const kept: string[] = [];
      let inIndex = false;
      for (const line of lines) {
        if (ANY_HEADING.test(line)) {
          inIndex = INDEX_HEADING.test(line.trim());
          kept.push(line);
          continue;
        }
        if (!inIndex) {
          const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
          if (bullet) {
            const { text } = splitMeta(bullet[1]!);
            if (text.toLowerCase().includes(needle)) {
              removed.push(line);
              continue;
            }
          }
        }
        kept.push(line);
      }

      if (removed.length === 0) {
        return { removed: [], filePath };
      }

      const nextContent = `${kept.join("\n")}\n`;
      atomicWriteUtf8(filePath, nextContent);

      return { removed, filePath };
    });
  }

  async removeExactEntry(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    text: string;
    actor: string;
  }): Promise<{ removed: string[]; filePath: string }> {
    return this.enqueue(() => {
      const res = this.removeExactLineInternal({
        scope: opts.scope,
        targetId: opts.targetId,
        topic: opts.topic,
        text: opts.text,
      });
      if (!res.removedLine) {
        return { removed: [], filePath: res.filePath };
      }
      return { removed: [res.removedLine], filePath: res.filePath };
    });
  }

  async editEntry(opts: {
    scope: MemoryScope;
    targetId?: string;
    topic?: string;
    oldText: string;
    newText: string;
    actor: string;
    source?: string;
  }): Promise<{ oldLine: string; newLine: string; filePath: string }> {
    return this.enqueue(() => {
      const res = this.replaceExactLineInternal(opts);
      return {
        oldLine: res.oldLine,
        newLine: res.newLine,
        filePath: res.filePath,
      };
    });
  }

  async moveEntry(opts: {
    fromScope: MemoryScope;
    fromTargetId?: string;
    fromTopic?: string;
    toScope: MemoryScope;
    toTargetId?: string;
    toTopic?: string;
    text: string;
    actor: string;
  }): Promise<{ fromLine: string; toLine: string; toFilePath: string }> {
    return this.enqueue(() => {
      const fromTopicClean = cleanMemoryTopic(opts.fromTopic);
      const toTopicClean = cleanMemoryTopic(opts.toTopic);
      if (
        opts.fromScope === opts.toScope &&
        (opts.fromTargetId ?? "") === (opts.toTargetId ?? "") &&
        (fromTopicClean ?? "") === (toTopicClean ?? "")
      ) {
        throw new Error("Source and destination memory locations are identical");
      }

      const srcSnap = this.readScope(
        opts.fromScope,
        opts.fromTargetId,
        opts.fromTopic,
      );
      const needle = cleanEntryText(opts.text);
      const found = srcSnap.entries.find(
        (e) => e.text === needle || e.rawLine === opts.text,
      );
      if (!found) {
        throw new Error("Memory entry not found in source scope");
      }

      const addedRes = this.addLineInternal({
        scope: opts.toScope,
        targetId: opts.toTargetId,
        topic: opts.toTopic,
        text: found.text,
        meta:
          Object.keys(found.meta).length > 0
            ? found.meta
            : { added: new Date().toISOString().slice(0, 10) },
      });

      const removedRes = this.removeExactLineInternal({
        scope: opts.fromScope,
        targetId: opts.fromTargetId,
        topic: opts.fromTopic,
        text: found.text,
      });

      const fromLine = removedRes.removedLine ?? found.rawLine;

      return {
        fromLine,
        toLine: addedRes.entryLine,
        toFilePath: addedRes.filePath,
      };
    });
  }

  recall(opts: {
    userId?: string;
    botId?: string;
    roomId?: string;
    isGroup?: boolean;
    query?: string;
    scope?: MemoryScope;
    topic?: string;
  }): {
    matches: Array<{
      scope: MemoryScope;
      targetId?: string;
      topic?: string;
      text: string;
      meta: Record<string, string>;
    }>;
    summaries: MemoryScopeSummary[];
  } {
    const requestedScope = opts.scope ? assertMemoryScope(opts.scope) : undefined;
    const isGroup = opts.isGroup === true;
    const scopesToRead = resolveVisibleMemoryTargets({
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup,
    }).filter((target) => !requestedScope || target.scope === requestedScope);

    const topicName = cleanMemoryTopic(opts.topic);
    const terms = opts.query
      ? opts.query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
      : [];

    const matches: Array<{
      scope: MemoryScope;
      targetId?: string;
      topic?: string;
      text: string;
      meta: Record<string, string>;
    }> = [];
    const summaries: MemoryScopeSummary[] = [];

    for (const target of scopesToRead) {
      const mainSnap = this.readScope(target.scope, target.targetId);
      const topicSummaries: Array<{ name: string; count: number }> = [];
      let total = mainSnap.entries.length;

      const filesToSearch: Array<{ topic?: string; snap: MemoryScopeSnapshot }> = [];
      if (!topicName) {
        filesToSearch.push({ snap: mainSnap });
        for (const t of mainSnap.topics) {
          const tSnap = this.readScope(target.scope, target.targetId, t);
          topicSummaries.push({ name: t, count: tSnap.entries.length });
          total += tSnap.entries.length;
          filesToSearch.push({ topic: t, snap: tSnap });
        }
      } else {
        const tSnap = this.readScope(target.scope, target.targetId, topicName);
        topicSummaries.push({ name: topicName, count: tSnap.entries.length });
        total = tSnap.entries.length;
        filesToSearch.push({ topic: topicName, snap: tSnap });
      }

      summaries.push({
        scope: target.scope,
        targetId: target.targetId,
        mainCount: mainSnap.entries.length,
        topics: topicSummaries,
        totalEntries: total,
      });

      for (const item of filesToSearch) {
        for (const entry of item.snap.entries) {
          if (terms.length > 0) {
            const hay = `${entry.text} ${Object.values(entry.meta).join(" ")}`.toLowerCase();
            if (!terms.every((t) => hay.includes(t))) continue;
          }
          matches.push({
            scope: target.scope,
            targetId: target.targetId,
            topic: item.topic,
            text: entry.text,
            meta: entry.meta,
          });
        }
      }
    }

    return { matches, summaries };
  }

  /**
   * Freezes memory per session on first render to keep LLM prefix cache stable.
   * Order: Team -> User (DM only; personal memory never leaks to groups) -> Bot -> Room (group only).
   */
  /**
   * Renders the Layer A `<memory>` block without mutating the per-session cache.
   */
  renderPromptSection(opts: {
    userId?: string;
    botId?: string;
    roomId?: string;
    isGroup: boolean;
  }): string {
    const blocks: string[] = [];
    const formatScopeBlock = (
      title: string,
      snap: MemoryScopeSnapshot,
    ): string | null => {
      if (snap.entries.length === 0 && snap.topics.length === 0) return null;
      const lines = [`[${title}]`];
      for (const e of snap.entries) {
        lines.push(`- ${e.text}`);
      }
      if (snap.topics.length > 0) {
        lines.push(
          `Topics (use recall(topic=...) to read): ${snap.topics.slice(0, 30).join(", ")}`,
        );
      }
      return lines.join("\n");
    };
    const targets = resolveVisibleMemoryTargets({
      botId: opts.botId,
      userId: opts.userId,
      roomId: opts.roomId,
      isGroup: opts.isGroup,
    });
    const allowedScopes: string[] = [];
    for (const target of targets) {
      const snap = this.readScope(target.scope, target.targetId);
      const title =
        target.scope === "global"
          ? "Global Memory"
          : target.scope === "bot"
            ? `Bot Memory (${target.targetId})`
            : opts.isGroup
              ? `Channel Memory (${target.targetId})`
              : "Direct Message Memory";
      const block = formatScopeBlock(title, snap);
      if (block) blocks.push(block);
      if (!allowedScopes.includes(target.scope)) allowedScopes.push(target.scope);
    }
    const scopeSummary = allowedScopes.length > 0 ? allowedScopes.join(", ") : "none";
    const boundaryLine = opts.isGroup
      ? `Context: group channel (${opts.roomId ?? "group"}). Accessible scopes: ${scopeSummary}.`
      : `Context: 1:1 direct message. Accessible scopes: ${scopeSummary}.`;
    return blocks.length > 0
      ? `<memory>\n${boundaryLine}\nAll main memory entries present at session start are loaded below; only call recall() for listed topics or facts saved during this session.\n\n${blocks.join("\n\n")}\n</memory>`
      : `<memory>\n${boundaryLine}\nLoaded entries: none. Do not call recall() unless looking up something saved during this session.\n</memory>`;
  }

  renderFrozenPromptSection(opts: {
    sessionId: string;
    userId?: string;
    botId?: string;
    roomId?: string;
    isGroup: boolean;
  }): string {
    const subjectKey = resolveMemorySubjectKey(opts);
    const key = memorySessionKey(opts.sessionId, subjectKey);
    const cached = this.sessionSnapshots.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const rendered = this.renderPromptSection(opts);
    this.sessionSnapshots.set(key, rendered);
    return rendered;
  }

  cacheSessionSnapshot(sessionId: string, rendered: string, subjectKey: string): void {
    if (!subjectKey) throw new Error("Missing memory visibility subject key");
    this.sessionSnapshots.set(memorySessionKey(sessionId, subjectKey), rendered);
  }

  clearSessionSnapshot(sessionId: string): void {
    const prefix = `${sessionId.length}:${sessionId}|`;
    for (const key of Array.from(this.sessionSnapshots.keys())) {
      if (key === sessionId || key.startsWith(prefix)) {
        this.sessionSnapshots.delete(key);
      }
    }
  }

  getKnowledgeBase(
    botIds: string[],
    roomIds: string[],
    _userIds: string[] = [],
  ): MemoryKnowledgeBase {
    const targets: Array<{ scope: MemoryScope; targetId?: string }> = [
      { scope: "global" },
    ];
    const botsDir = path.join(this.rootDir, "bots");
    const diskBotIds = existsSync(botsDir)
      ? readdirSync(botsDir).map(decodeMemoryTargetId)
      : [];
    for (const id of Array.from(new Set([...botIds.map(String), ...diskBotIds])).sort()) {
      if (id) targets.push({ scope: "bot", targetId: id });
    }
    const roomsDir = path.join(this.rootDir, "rooms");
    const diskRoomIds = existsSync(roomsDir)
      ? readdirSync(roomsDir).map(decodeMemoryTargetId)
      : [];
    for (
      const id of Array.from(
        new Set([...roomIds.map(String), ...diskRoomIds]),
      ).sort()
    ) {
      if (id) targets.push({ scope: "channel", targetId: id });
    }

    const files: MemoryKbFile[] = [];
    const entries: MemoryPanelEntry[] = [];
    let totalBytes = 0;

    const inspectSnap = (
      scope: MemoryScope,
      targetId: string | undefined,
      topic: string | undefined,
      snap: MemoryScopeSnapshot,
    ) => {
      const exists = existsSync(snap.filePath);
      let sizeBytes = 0;
      let mtimeMs = 0;
      if (exists) {
        const st = statSync(snap.filePath);
        sizeBytes = st.size;
        mtimeMs = st.mtimeMs;
      }
      if (exists || snap.entries.length > 0) {
        totalBytes += sizeBytes;
        files.push({
          scope,
          targetId,
          topic,
          fileName: path.basename(snap.filePath),
          filePath: snap.filePath,
          entries: snap.entries.length,
          sizeBytes,
          mtimeMs,
        });
      }
      for (const e of snap.entries) {
        entries.push({
          scope,
          targetId,
          topic,
          text: e.text,
          meta: e.meta,
          rawLine: e.rawLine,
        });
      }
    };

    for (const t of targets) {
      const mainSnap = this.readScope(t.scope, t.targetId);
      inspectSnap(t.scope, t.targetId, undefined, mainSnap);
      for (const topicName of mainSnap.topics) {
        const tSnap = this.readScope(t.scope, t.targetId, topicName);
        inspectSnap(t.scope, t.targetId, topicName, tSnap);
      }
    }

    return {
      rootDir: this.rootDir,
      totalEntries: entries.length,
      totalFiles: files.length,
      totalBytes,
      files,
      entries,
    };
  }

  getOverview(
    botIds: string[],
    roomIds: string[],
    _userIds: string[] = [],
  ): MemoryScopeSummary[] {
    const out: MemoryScopeSummary[] = [];
    const summarize = (scope: MemoryScope, targetId?: string) => {
      const mainSnap = this.readScope(scope, targetId);
      const topicSummaries = mainSnap.topics.map((t) => ({
        name: t,
        count: this.readScope(scope, targetId, t).entries.length,
      }));
      const totalEntries =
        mainSnap.entries.length +
        topicSummaries.reduce((acc, cur) => acc + cur.count, 0);
      out.push({
        scope,
        targetId,
        mainCount: mainSnap.entries.length,
        topics: topicSummaries,
        totalEntries,
      });
    };
    summarize("global");
    const botsDir = path.join(this.rootDir, "bots");
    const diskBotIds = existsSync(botsDir)
      ? readdirSync(botsDir).map(decodeMemoryTargetId)
      : [];
    for (const id of Array.from(new Set([...botIds.map(String), ...diskBotIds])).sort()) {
      if (id) summarize("bot", id);
    }
    const roomsDir = path.join(this.rootDir, "rooms");
    const diskRoomIds = existsSync(roomsDir)
      ? readdirSync(roomsDir).map(decodeMemoryTargetId)
      : [];
    for (
      const id of Array.from(
        new Set([...roomIds.map(String), ...diskRoomIds]),
      ).sort()
    ) {
      if (id) summarize("channel", id);
    }
    return out;
  }

  async setEntryPin(opts: {
    scope: MemoryScope;
    targetId?: string;
    match: string;
    pinned: boolean;
    actor: string;
  }): Promise<{ updated: boolean; text?: string; topic?: string }> {
    return this.enqueue(() => {
      const needle = opts.match.trim().toLowerCase();
      if (!needle) return { updated: false };
      const mainSnap = this.readScope(opts.scope, opts.targetId);
      const topicsToCheck: Array<string | undefined> = [undefined, ...mainSnap.topics];
      for (const topic of topicsToCheck) {
        const { filePath, topicName } = this.filePathFor(opts.scope, opts.targetId, topic);
        if (!existsSync(filePath)) continue;
        const raw = readFileSync(filePath, "utf8");
        const lines = raw.replace(/\r\n?/g, "\n").split("\n");
        let inIndex = false;
        let hitIdx = -1;
        let hitText = "";
        let hitMeta: Record<string, string> = {};
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (ANY_HEADING.test(line)) {
            inIndex = INDEX_HEADING.test(line.trim());
            continue;
          }
          if (inIndex) continue;
          const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
          if (!bullet) continue;
          const parsed = splitMeta(bullet[1]!);
          const idMatch = parsed.meta.id && parsed.meta.id.toLowerCase() === needle;
          const textMatch = parsed.text.toLowerCase() === needle || parsed.text.toLowerCase().includes(needle);
          if (idMatch || textMatch) {
            hitIdx = i;
            hitText = parsed.text;
            hitMeta = { ...parsed.meta };
            break;
          }
        }
        if (hitIdx === -1) continue;
        if (opts.pinned) hitMeta.pinned = "user";
        else delete hitMeta.pinned;
        const after = formatEntryLine(hitText, hitMeta);
        lines[hitIdx] = after;
        atomicWriteUtf8(filePath, `${lines.join("\n").replace(/\n+$/, "")}\n`);
        return { updated: true, text: hitText, topic: topicName };
      }
      return { updated: false };
    });
  }

  replaceSharedMirror(
    scope: MemoryScope,
    entries: Array<{
      id?: string;
      topic?: string;
      text: string;
      tags?: string[];
      pinned?: boolean;
      untilMs?: number | null;
      updatedBy?: string;
      updatedAt?: number;
    }>,
  ): void {
    const canonical = assertMemoryScope(scope);
    if (canonical !== "global") {
      throw new Error(`Shared mirror only supports global memory, got "${scope}"`);
    }
    const dir = path.dirname(this.filePathFor("global").filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const residentLines: string[] = [];
    const byTopic = new Map<string, string[]>();
    for (const e of entries) {
      const text = cleanEntryText(e.text);
      if (!text) continue;
      const meta: Record<string, string> = {};
      if (e.id) meta.id = e.id;
      if (Array.isArray(e.tags) && e.tags.length > 0) meta.tags = e.tags.join(", ");
      if (e.pinned) meta.pinned = "user";
      if (e.untilMs && Number.isFinite(e.untilMs)) {
        meta.until = new Date(e.untilMs).toISOString().slice(0, 10);
      }
      if (e.updatedBy) meta.by = e.updatedBy;
      meta.source = "control-plane";
      if (e.updatedAt && Number.isFinite(e.updatedAt)) {
        meta.added = new Date(e.updatedAt).toISOString().slice(0, 10);
      }
      const line = formatEntryLine(text, meta);
      const topic = e.topic?.trim() ? cleanMemoryTopic(e.topic) : undefined;
      if (!topic) {
        residentLines.push(line);
      } else {
        const list = byTopic.get(topic) ?? [];
        list.push(line);
        byTopic.set(topic, list);
      }
    }

    const topicNames = Array.from(byTopic.keys()).sort();
    const mainParts: string[] = ["# Memory"];
    if (residentLines.length > 0) {
      mainParts.push("", ...residentLines);
    }
    mainParts.push("", "## Index");
    for (const tName of topicNames) {
      mainParts.push(`- [[${tName}]]`);
    }
    atomicWriteUtf8(path.join(dir, MAIN_FILE), `${mainParts.join("\n")}\n`);

    const keepFiles = new Set<string>([MAIN_FILE, ...topicNames.map((tName) => `${tName}.md`)]);
    for (const [tName, tLines] of byTopic.entries()) {
      const content = `# ${tName}\n\n${tLines.join("\n")}\n`;
      atomicWriteUtf8(path.join(dir, `${tName}.md`), content);
    }
    try {
      for (const file of readdirSync(dir)) {
        if (file.endsWith(".md") && !keepFiles.has(file)) {
          rmSync(path.join(dir, file), { force: true });
        }
      }
    } catch {
      // ignore cleanup races
    }
  }

  listScopeStructured(
    scope: MemoryScope,
    targetId?: string,
  ): {
    resident: Array<{
      id: string;
      scope: MemoryScope;
      topic: string;
      text: string;
      tags: string[];
      pinned: boolean;
      until: string | null;
      meta: Record<string, string>;
    }>;
    topics: Array<{
      topic: string;
      entries: Array<{
        id: string;
        scope: MemoryScope;
        topic: string;
        text: string;
        tags: string[];
        pinned: boolean;
        until: string | null;
        meta: Record<string, string>;
      }>;
    }>;
  } {
    const mapEntry = (e: MemoryEntry, topic: string) => {
      const tags = (e.meta.tags ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const id =
        e.meta.id?.trim() ||
        createHash("sha256")
          .update(`${scope}\0${targetId ?? ""}\0${topic}\0${e.text.trim().toLowerCase()}`)
          .digest("hex")
          .slice(0, 12);
      const pinned = e.meta.pinned === "true" || e.meta.pinned === "user" || e.meta.pinned === "1";
      return {
        id,
        scope,
        topic,
        text: e.text,
        tags,
        pinned,
        until: e.meta.until ?? null,
        meta: { ...e.meta, pinned: pinned ? "true" : "" },
      };
    };

    const mainSnap = this.readScope(scope, targetId);
    const resident = mainSnap.entries.map((e) => mapEntry(e, ""));
    const topics = mainSnap.topics.map((tp) => {
      const tSnap = this.readScope(scope, targetId, tp);
      return {
        topic: tp,
        entries: tSnap.entries.map((e) => mapEntry(e, tp)),
      };
    });
    return { resident, topics };
  }
}
