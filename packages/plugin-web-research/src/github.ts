import { execFileSync } from "node:child_process";

import type { Context } from "cordis";

import { TtlCache } from "./cache.js";

export interface GitHubAccessPolicy {
  enabled: boolean;
  token: string;
  authSource: "config" | "env" | "gh-cli" | "anonymous";
  useGhCliToken: boolean;
  allowPrivateRepos: boolean;
}

export interface GitHubToolOptions {
  token?: string;
  useGhCliToken?: boolean;
  allowPrivateRepos?: boolean;
  policy?: GitHubAccessPolicy;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

export function createGitHubAccessPolicy(
  opts: GitHubToolOptions & { enabled?: boolean } = {},
): GitHubAccessPolicy {
  const enabled = opts.enabled !== false;
  const auth = enabled
    ? resolveGitHubAuth(opts)
    : { token: "", source: "anonymous" as const };
  return {
    enabled,
    token: auth.token,
    authSource: auth.source,
    useGhCliToken: opts.useGhCliToken !== false,
    allowPrivateRepos: Boolean(opts.allowPrivateRepos),
  };
}

interface ParsedGitHubTarget {
  owner: string;
  repo: string;
  path?: string;
  ref?: string;
}

const VALID_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const VALID_REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const MAX_GITHUB_BODY_BYTES = 2 * 1024 * 1024;

function isSafeOwnerRepo(owner: string, repo: string): boolean {
  if (!VALID_OWNER_RE.test(owner)) return false;
  if (!VALID_REPO_RE.test(repo) || repo === "." || repo === "..") return false;
  return true;
}

function encodeSafeRepoPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  const segments = cleaned.split("/");
  const encoded: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      throw new Error(`Invalid repository path segment "${seg}".`);
    }
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      // Keep raw segment if not valid percent-encoding
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new Error(`Invalid repository path segment "${seg}".`);
    }
    encoded.push(encodeURIComponent(seg));
  }
  return encoded.join("/");
}

function buildSafeRepoApiUrl(
  owner: string,
  repo: string,
  subResource: string,
): string {
  if (!isSafeOwnerRepo(owner, repo)) {
    throw new Error(`Invalid GitHub repository "${owner}/${repo}".`);
  }
  const expectedPrefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const url = new URL(`https://api.github.com${expectedPrefix}${subResource}`);
  if (
    url.origin !== "https://api.github.com" ||
    (url.pathname !== expectedPrefix && !url.pathname.startsWith(`${expectedPrefix}/`))
  ) {
    throw new Error("Blocked path traversal outside target GitHub repository.");
  }
  return url.toString();
}

function assertPublicSearchQuery(query: string): void {
  if (/\bis:(?:private|internal)\b/i.test(query)) {
    throw new Error("Private/internal repository search qualifiers are disabled.");
  }
}

/**
 * Parses `owner/repo` or full GitHub URLs (`https://github.com/owner/repo[/blob|tree/ref/path]`).
 */
export function parseGitHubTarget(raw: string): ParsedGitHubTarget | null {
  const input = raw.trim().replace(/^<|>$/g, "");
  if (!input) return null;

  const urlMatch =
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s#?]+)\/([^/\s#?]+)(?:\/(blob|tree)\/([^/\s#?]+)\/([^#?]*))?/i.exec(
      input,
    );
  if (urlMatch) {
    let owner: string;
    let repo: string;
    try {
      owner = decodeURIComponent(urlMatch[1]!);
      repo = decodeURIComponent(urlMatch[2]!).replace(/\.git$/i, "");
    } catch {
      return null;
    }
    if (!isSafeOwnerRepo(owner, repo)) return null;
    const ref = urlMatch[4] ? decodeURIComponent(urlMatch[4]) : undefined;
    const subPath = urlMatch[5]
      ? decodeURIComponent(urlMatch[5]).replace(/\/+$/, "")
      : undefined;
    return { owner, repo, ref, path: subPath || undefined };
  }

  const slugMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
    input,
  );
  if (slugMatch) {
    const owner = slugMatch[1]!;
    const repo = slugMatch[2]!;
    if (!isSafeOwnerRepo(owner, repo)) return null;
    return { owner, repo };
  }
  return null;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n...[truncated ${text.length - maxChars} chars]`;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function resolveGitHubAuth(opts: GitHubToolOptions = {}): {
  token: string;
  source: "config" | "env" | "gh-cli" | "anonymous";
} {
  if (opts.token?.trim()) {
    return { token: opts.token.trim(), source: "config" };
  }
  const envTok = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (envTok) {
    return { token: envTok, source: "env" };
  }
  if (opts.useGhCliToken !== false) {
    try {
      const ghTok = execFileSync("gh", ["auth", "token"], {
        encoding: "utf8",
        timeout: 3_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (ghTok) {
        return { token: ghTok, source: "gh-cli" };
      }
    } catch {
      // gh not installed or not logged in
    }
  }
  return { token: "", source: "anonymous" };
}

export interface GitHubClient {
  authSource: "config" | "env" | "gh-cli" | "anonymous";
  allowPrivateRepos: boolean;
  policy: GitHubAccessPolicy;
  cache: TtlCache<string>;
  ghFetch: (
    url: string,
    accept?: string,
  ) => Promise<{ ok: boolean; status: number; text: string; rateNote: string }>;
  formatApiError: (status: number, body: string, rateNote: string) => string;
  ensurePublicRepo: (
    slug: string,
  ) => Promise<{ allowed: boolean; error?: string; repoData?: Record<string, unknown> }>;
  fetchRepoJson: (
    owner: string,
    repo: string,
  ) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }>;
  fetchReadmeRaw: (
    owner: string,
    repo: string,
    ref?: string,
  ) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  fetchContents: (
    owner: string,
    repo: string,
    cleanPath: string,
    ref?: string,
    accept?: string,
  ) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
}

/**
 * Creates a reusable read-only GitHub API client with token caching,
 * public-repo enforcement, and bounded response reading.
 */
export function createGitHubClient(opts: GitHubToolOptions = {}): GitHubClient {
  const cache = new TtlCache<string>(opts.cacheTtlMs ?? 20 * 60 * 1000, 200);
  const publicRepoCache = new TtlCache<boolean>(30 * 60 * 1000, 300);
  const timeoutMs = Math.max(3_000, opts.timeoutMs ?? 12_000);
  const policy = opts.policy ?? createGitHubAccessPolicy(opts);

  const buildHeaders = (accept = "application/vnd.github+json") => {
    const headers: Record<string, string> = {
      accept,
      "user-agent": "Megrez-WebResearch/0.1",
      "x-github-api-version": "2022-11-28",
    };
    if (policy.token) {
      headers.authorization = `Bearer ${policy.token}`;
    }
    return headers;
  };

  const ghFetch = async (
    url: string,
    accept = "application/vnd.github+json",
  ): Promise<{ ok: boolean; status: number; text: string; rateNote: string }> => {
    const res = await fetch(url, {
      method: "GET",
      headers: buildHeaders(accept),
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const remaining = res.headers.get("x-ratelimit-remaining");
    const limit = res.headers.get("x-ratelimit-limit");
    const rateNote =
      remaining !== null && limit !== null
        ? `rate_limit=${remaining}/${limit}`
        : "";
    let text = "";
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (total + value.byteLength > MAX_GITHUB_BODY_BYTES) {
            chunks.push(value.subarray(0, MAX_GITHUB_BODY_BYTES - total));
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(chunks).toString("utf8");
    } else {
      text = await res.text();
    }
    return { ok: res.ok, status: res.status, text, rateNote };
  };

  const formatApiError = (status: number, body: string, rateNote: string) => {
    if (status === 404) {
      return "GitHub returned 404 (repository/path not found or private).";
    }
    if (status === 403 || status === 429) {
      return `GitHub API rate-limited or forbidden (HTTP ${status}${rateNote ? `, ${rateNote}` : ""}). Configure a read-only GITHUB_TOKEN in ~/.megrez/megrez.yml to raise the limit from 60 to 5000 req/hr.`;
    }
    return `GitHub API error HTTP ${status}: ${body.slice(0, 240)}`;
  };

  const ensurePublicRepo = async (
    slug: string,
  ): Promise<{ allowed: boolean; error?: string; repoData?: Record<string, unknown> }> => {
    if (policy.allowPrivateRepos) return { allowed: true };
    const cached = publicRepoCache.get(slug);
    if (cached === true) return { allowed: true };
    if (cached === false) {
      return {
        allowed: false,
        error: "Access denied: private repositories are blocked by GitHub access policy.",
      };
    }
    const [owner, repo] = slug.split("/");
    if (!owner || !repo || !isSafeOwnerRepo(owner, repo)) {
      return { allowed: false, error: `Invalid GitHub repository "${slug}".` };
    }
    const res = await ghFetch(buildSafeRepoApiUrl(owner, repo, ""));
    if (!res.ok) {
      return { allowed: false, error: formatApiError(res.status, res.text, res.rateNote) };
    }
    const r = asObj(JSON.parse(res.text));
    const isPublic = r.private !== true;
    publicRepoCache.set(slug, isPublic);
    if (!isPublic) {
      return {
        allowed: false,
        error: "Access denied: private repositories are blocked by GitHub access policy.",
      };
    }
    return { allowed: true, repoData: r };
  };

  const fetchRepoJson = async (
    owner: string,
    repo: string,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> => {
    const slug = `${owner}/${repo}`;
    const pubCheck = await ensurePublicRepo(slug);
    if (!pubCheck.allowed) {
      return { ok: false, error: pubCheck.error ?? "Access denied." };
    }
    if (pubCheck.repoData) {
      return { ok: true, data: pubCheck.repoData };
    }
    const res = await ghFetch(buildSafeRepoApiUrl(owner, repo, ""));
    if (!res.ok) {
      return { ok: false, error: formatApiError(res.status, res.text, res.rateNote) };
    }
    return { ok: true, data: asObj(JSON.parse(res.text)) };
  };

  const fetchReadmeRaw = async (
    owner: string,
    repo: string,
    ref = "",
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
    const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const res = await ghFetch(
      buildSafeRepoApiUrl(owner, repo, `/readme${refQ}`),
      "application/vnd.github.raw+json",
    );
    if (!res.ok) {
      return { ok: false, error: formatApiError(res.status, res.text, res.rateNote) };
    }
    return { ok: true, text: res.text };
  };

  const fetchContents = async (
    owner: string,
    repo: string,
    cleanPath: string,
    ref = "",
    accept = "application/vnd.github+json",
  ): Promise<{ ok: true; text: string } | { ok: false; error: string }> => {
    const encodedPath = encodeSafeRepoPath(cleanPath);
    const pathPart = encodedPath ? `/${encodedPath}` : "";
    const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const res = await ghFetch(
      buildSafeRepoApiUrl(owner, repo, `/contents${pathPart}${refQ}`),
      accept,
    );
    if (!res.ok) {
      return { ok: false, error: formatApiError(res.status, res.text, res.rateNote) };
    }
    return { ok: true, text: res.text };
  };

  return {
    authSource: policy.authSource,
    allowPrivateRepos: policy.allowPrivateRepos,
    policy,
    cache,
    ghFetch,
    formatApiError,
    ensurePublicRepo,
    fetchRepoJson,
    fetchReadmeRaw,
    fetchContents,
  };
}

export async function registerGitHubTool(
  ctx: Context,
  opts: GitHubToolOptions = {},
): Promise<{ authSource: "config" | "env" | "gh-cli" | "anonymous" }> {
  const client = createGitHubClient(opts);
  const {
    authSource,
    cache,
    ghFetch,
    formatApiError,
    ensurePublicRepo,
    policy,
  } = client;

  await ctx.agentTools.registerTool(
    {
      name: "github_inspect",
      capability: "general",
      description:
        "Read-only public GitHub API toolkit: search public repositories, code, or issues; inspect repo metadata; read README; browse directory tree; or read a specific source file. Accepts either `owner/repo` or a full `https://github.com/...` URL.",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: [
              "repo",
              "readme",
              "tree",
              "file",
              "search_repos",
              "search_code",
              "search_issues",
            ],
            description:
              "Action to perform: repo (overview), readme (README text), tree (directory listing), file (read a source file), search_repos (search public repos), search_code (search code inside a repo or across public GitHub), search_issues (search issues/PRs).",
          },
          repo: {
            type: "string",
            description:
              "Target repository as `owner/repo` or full GitHub URL (required for repo/readme/tree/file; optional filter for search_issues).",
          },
          path: {
            type: "string",
            description:
              "File or directory path inside the repo (for `tree` or `file`; optional if already embedded in the GitHub URL).",
          },
          ref: {
            type: "string",
            description: "Optional branch, tag, or commit SHA (defaults to repo default branch).",
          },
          query: {
            type: "string",
            description: "Search keywords (for `search_repos` or `search_issues`).",
          },
          sort: {
            type: "string",
            enum: ["best", "stars", "updated"],
            description: "Sort order for search_repos/search_issues (default best).",
          },
          limit: {
            type: "number",
            description: "Max search results or tree entries (default 6 for search, 60 for tree).",
          },
          start_line: {
            type: "number",
            description: "Optional 1-based start line for `file` action.",
          },
          end_line: {
            type: "number",
            description: "Optional 1-based inclusive end line for `file` action.",
          },
        },
        required: ["action"],
      },
      execute: async (args) => {
        if (!policy.enabled) {
          return { text: "GitHub access is disabled by policy.", isError: true };
        }
        const action = String(args.action ?? "").trim();
        const rawRepo = typeof args.repo === "string" ? args.repo.trim() : "";
        const parsed = rawRepo ? parseGitHubTarget(rawRepo) : null;
        const subPath =
          (typeof args.path === "string" && args.path.trim()) ||
          parsed?.path ||
          "";
        const ref =
          (typeof args.ref === "string" && args.ref.trim()) || parsed?.ref || "";
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const sort = typeof args.sort === "string" ? args.sort.trim() : "best";

        try {
          if (action === "search_repos") {
            if (!query) {
              return { text: "Missing `query` for search_repos.", isError: true };
            }
            if (!policy.allowPrivateRepos) assertPublicSearchQuery(query);
            const limit = Math.min(Math.max(Number(args.limit) || 6, 1), 10);
            const sortParam = sort === "best" ? "" : `&sort=${encodeURIComponent(sort)}`;
            const safeQuery = policy.allowPrivateRepos ? query : `(${query}) is:public`;
            const cacheKey = `search_repos:${safeQuery}:${sort}:${limit}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(safeQuery)}&per_page=${limit}${sortParam}`;
            const res = await ghFetch(url);
            if (!res.ok) {
              return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
            }
            const data = asObj(JSON.parse(res.text));
            const rawItems = Array.isArray(data.items) ? data.items : [];
            const items = policy.allowPrivateRepos
              ? rawItems
              : rawItems.filter((raw) => asObj(raw).private !== true);
            if (items.length === 0) {
              return { text: `No public GitHub repositories matched "${query}".` };
            }
            const lines = [
              `GitHub repo search "${query}" (showing ${items.length}):`,
            ];
            for (const raw of items) {
              const it = asObj(raw);
              const lic = asObj(it.license).spdx_id || "none";
              const pushed = String(it.pushed_at ?? "").slice(0, 10);
              const desc = String(it.description ?? "").trim().slice(0, 140);
              lines.push(
                `- ${it.full_name} ★${it.stargazers_count ?? 0} | ${it.language ?? "n/a"} | license:${lic} | updated:${pushed}\n  ${desc || "(no description)"}\n  ${it.html_url}`,
              );
            }
            const out = lines.join("\n");
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (action === "search_code") {
            if (!query) {
              return { text: "Missing `query` for search_code.", isError: true };
            }
            if (!policy.allowPrivateRepos) {
              assertPublicSearchQuery(query);
              // Validate any inline `repo:owner/name` qualifier in query to prevent private-repo oracle
              for (const m of query.matchAll(/\brepo:([^\s]+)/gi)) {
                const inlineParsed = parseGitHubTarget(m[1]!);
                if (!inlineParsed) {
                  return { text: `Invalid inline repo qualifier "${m[1]}".`, isError: true };
                }
                const check = await ensurePublicRepo(`${inlineParsed.owner}/${inlineParsed.repo}`);
                if (!check.allowed) {
                  return { text: check.error ?? "Access denied.", isError: true };
                }
              }
            }
            const limit = Math.min(Math.max(Number(args.limit) || 6, 1), 10);
            if (parsed) {
              const check = await ensurePublicRepo(`${parsed.owner}/${parsed.repo}`);
              if (!check.allowed) {
                return { text: check.error ?? "Access denied.", isError: true };
              }
            }
            const scoped = parsed
              ? `${query} repo:${parsed.owner}/${parsed.repo}`
              : query;
            const cacheKey = `search_code:${scoped}:${limit}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            const url = `https://api.github.com/search/code?q=${encodeURIComponent(scoped)}&per_page=${limit}`;
            const res = await ghFetch(url, "application/vnd.github.text-match+json");
            if (!res.ok) {
              return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
            }
            const data = asObj(JSON.parse(res.text));
            const rawItems = Array.isArray(data.items) ? data.items : [];
            const items = policy.allowPrivateRepos
              ? rawItems
              : rawItems.filter((raw) => asObj(asObj(raw).repository).private !== true);
            if (items.length === 0) {
              return { text: `No public GitHub code matched "${scoped}".` };
            }
            const lines = [`GitHub code search "${scoped}" (showing ${items.length}):`];
            for (const raw of items) {
              const it = asObj(raw);
              const repoObj = asObj(it.repository);
              const matches = Array.isArray(it.text_matches)
                ? it.text_matches
                    .slice(0, 2)
                    .map((tm) => String(asObj(tm).fragment ?? "").replace(/\s+/g, " ").trim().slice(0, 140))
                    .filter(Boolean)
                    .join(" | ")
                : "";
              lines.push(
                `- ${repoObj.full_name}/${it.path}\n  ${matches || "(matched)"}\n  ${it.html_url}`,
              );
            }
            const out = lines.join("\n");
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (action === "search_issues") {
            if (!query) {
              return { text: "Missing `query` for search_issues.", isError: true };
            }
            if (!policy.allowPrivateRepos) assertPublicSearchQuery(query);
            if (parsed) {
              const check = await ensurePublicRepo(`${parsed.owner}/${parsed.repo}`);
              if (!check.allowed) {
                return { text: check.error ?? "Access denied.", isError: true };
              }
            }
            const limit = Math.min(Math.max(Number(args.limit) || 6, 1), 10);
            const scopedQuery = parsed
              ? `${query} repo:${parsed.owner}/${parsed.repo}`
              : query;
            const safeQuery = policy.allowPrivateRepos ? scopedQuery : `(${scopedQuery}) is:public`;
            const sortParam = sort === "best" ? "" : `&sort=${encodeURIComponent(sort)}`;
            const cacheKey = `search_issues:${safeQuery}:${sort}:${limit}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            const url = `https://api.github.com/search/issues?q=${encodeURIComponent(safeQuery)}&per_page=${limit}${sortParam}`;
            const res = await ghFetch(url);
            if (!res.ok) {
              return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
            }
            const data = asObj(JSON.parse(res.text));
            const rawItems = Array.isArray(data.items) ? data.items : [];
            const items = policy.allowPrivateRepos
              ? rawItems
              : rawItems.filter((raw) => asObj(asObj(raw).repository).private !== true);
            if (items.length === 0) {
              return { text: `No public GitHub issues/PRs matched "${scopedQuery}".` };
            }
            const lines = [`GitHub issues/PRs for "${scopedQuery}" (${items.length}):`];
            for (const raw of items) {
              const it = asObj(raw);
              const kind = it.pull_request ? "PR" : "Issue";
              const updated = String(it.updated_at ?? "").slice(0, 10);
              lines.push(
                `- [${kind} #${it.number} · ${it.state}] ${it.title} (${updated})\n  ${it.html_url}`,
              );
            }
            const out = lines.join("\n");
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (!parsed) {
            return {
              text: "Invalid or missing `repo`. Provide `owner/repo` or a full `https://github.com/owner/repo` URL.",
              isError: true,
            };
          }
          const slug = `${parsed.owner}/${parsed.repo}`;
          const pubCheck = await ensurePublicRepo(slug);
          if (!pubCheck.allowed) {
            return { text: pubCheck.error ?? "Access denied.", isError: true };
          }

          if (action === "repo") {
            const cacheKey = `repo:${slug}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            let r = pubCheck.repoData;
            if (!r) {
              const res = await ghFetch(
                buildSafeRepoApiUrl(parsed.owner, parsed.repo, ""),
              );
              if (!res.ok) {
                return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
              }
              r = asObj(JSON.parse(res.text));
            }
            const lic = asObj(r.license).spdx_id || asObj(r.license).name || "none";
            const topics = Array.isArray(r.topics) ? r.topics.join(", ") : "";
            const lines = [
              `Repository: ${r.full_name} (${r.html_url})`,
              `Description: ${r.description || "(none)"}`,
              `Stats: ★${r.stargazers_count ?? 0} | forks=${r.forks_count ?? 0} | open_issues=${r.open_issues_count ?? 0} | archived=${Boolean(r.archived)}`,
              `Language: ${r.language || "n/a"} | License: ${lic} | Default branch: ${r.default_branch || "main"}`,
              `Created: ${String(r.created_at ?? "").slice(0, 10)} | Last push: ${String(r.pushed_at ?? "").slice(0, 10)}`,
              ...(r.homepage ? [`Homepage: ${r.homepage}`] : []),
              ...(topics ? [`Topics: ${topics}`] : []),
            ];
            const out = lines.join("\n");
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (action === "readme") {
            const cacheKey = `readme:${slug}:${ref}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : "";
            const res = await ghFetch(
              buildSafeRepoApiUrl(parsed.owner, parsed.repo, `/readme${refQ}`),
              "application/vnd.github.raw+json",
            );
            if (!res.ok) {
              return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
            }
            const out = `README of ${slug}${ref ? `@${ref}` : ""}:\n\n${clipText(res.text.trim(), 10_000)}`;
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (action === "tree") {
            const limit = Math.min(Math.max(Number(args.limit) || 60, 5), 150);
            const cleanPath = subPath.replace(/^\/+|\/+$/g, "");
            const cacheKey = `tree:${slug}:${ref}:${cleanPath}:${limit}`;
            const cached = cache.get(cacheKey);
            if (cached) return { text: cached };

            const safeEncoded = encodeSafeRepoPath(cleanPath);
            const encodedPath = safeEncoded ? `/${safeEncoded}` : "";
            const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : "";
            const res = await ghFetch(
              buildSafeRepoApiUrl(parsed.owner, parsed.repo, `/contents${encodedPath}${refQ}`),
            );
            if (!res.ok) {
              return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
            }
            const parsedJson = JSON.parse(res.text) as unknown;
            if (!Array.isArray(parsedJson)) {
              const single = asObj(parsedJson);
              return {
                text: `${cleanPath || "/"} is a file (${single.size ?? "?"} bytes). Use action="file" to read it.`,
              };
            }
            const entries = parsedJson
              .map((raw) => {
                const it = asObj(raw);
                const isDir = it.type === "dir";
                const size = isDir ? "" : ` (${it.size ?? 0}B)`;
                return `${isDir ? "[dir] " : "      "}${it.path}${size}`;
              })
              .slice(0, limit);
            const more =
              parsedJson.length > limit
                ? `\n...(${parsedJson.length - limit} more entries)`
                : "";
            const out = `Directory ${slug}/${cleanPath}${ref ? `@${ref}` : ""} (${parsedJson.length} entries):\n${entries.join("\n")}${more}`;
            cache.set(cacheKey, out);
            return { text: out };
          }

          if (action === "file") {
            const cleanPath = subPath.replace(/^\/+/, "");
            if (!cleanPath) {
              return {
                text: "Missing `path` for `file` action (e.g. `src/index.ts`).",
                isError: true,
              };
            }
            const startLine = Math.max(1, Number(args.start_line) || 1);
            const endLine = Number(args.end_line) || 0;
            const cacheKey = `file:${slug}:${ref}:${cleanPath}`;
            let rawText = cache.get(cacheKey);
            if (rawText === undefined) {
              const encodedPath = encodeSafeRepoPath(cleanPath);
              if (!encodedPath) {
                return { text: "Invalid `path` for `file` action.", isError: true };
              }
              const refQ = ref ? `?ref=${encodeURIComponent(ref)}` : "";
              const res = await ghFetch(
                buildSafeRepoApiUrl(parsed.owner, parsed.repo, `/contents/${encodedPath}${refQ}`),
                "application/vnd.github.raw+json",
              );
              if (!res.ok) {
                return { text: formatApiError(res.status, res.text, res.rateNote), isError: true };
              }
              if (res.text.includes("\0")) {
                return { text: `File ${slug}/${cleanPath} appears to be binary and cannot be displayed.`, isError: true };
              }
              rawText = res.text;
              cache.set(cacheKey, rawText);
            }
            const allLines = rawText.split(/\r?\n/);
            const effectiveEnd =
              endLine > 0 ? Math.min(allLines.length, endLine) : Math.min(allLines.length, startLine + 249);
            const sliced = allLines
              .slice(startLine - 1, effectiveEnd)
              .map((l, idx) => `${startLine + idx}: ${l}`)
              .join("\n");
            const out = `File ${slug}/${cleanPath}${ref ? `@${ref}` : ""} (lines ${startLine}-${effectiveEnd} of ${allLines.length}):\n\n${clipText(sliced, 10_000)}`;
            return { text: out };
          }

          return {
            text: `Unsupported github_inspect action "${action}".`,
            isError: true,
          };
        } catch (err) {
          return {
            text: `github_inspect failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
      },
    },
    ctx,
  );
  return { authSource };
}
