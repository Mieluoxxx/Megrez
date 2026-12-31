import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expandHomePath } from "@megrez/core";

export interface SnowLumaWsServerEntry {
  name?: string;
  host?: string;
  port?: number;
  path?: string;
  role?: string;
  accessToken?: string;
  messageFormat?: string;
  reportSelfMessage?: boolean;
}

export interface SnowLumaHttpServerEntry {
  name?: string;
  host?: string;
  port?: number;
  path?: string;
  accessToken?: string;
  messageFormat?: string;
  reportSelfMessage?: boolean;
}

export interface SnowLumaRawOneBotConfig {
  mode?: string;
  networks?: {
    wsServers?: SnowLumaWsServerEntry[];
    httpServers?: SnowLumaHttpServerEntry[];
  };
}

export interface ResolvedSnowLumaEndpoint {
  uin?: string;
  wsUrl?: string;
  wsAccessToken?: string;
  httpUrl?: string;
  httpAccessToken?: string;
  source: string;
}

export interface SnowLumaDiscoveryOptions {
  /** Direct WebSocket URL (e.g. `ws://127.0.0.1:3001/`) */
  url?: string;
  /** Direct HTTP URL (e.g. `http://127.0.0.1:3000/`) */
  httpUrl?: string;
  /** Direct access token */
  token?: string;
  /** Account UIN to match `onebot_<uin>.json` */
  uin?: string;
  /** Specific adapter name inside SnowLuma's `networks.wsServers` (e.g. `ws-default`) */
  adapterName?: string;
  /** Local SnowLuma `config/` directory containing `onebot_<uin>.json` & `onebot.json` */
  configDir?: string;
  /** Direct path to a SnowLuma `onebot_<uin>.json` file */
  configFile?: string;
  /** Docker container name running SnowLuma (reads `/app/data/config/onebot[_<uin>].json`) */
  dockerContainer?: string;
  /** Inside-container config dir (default `/app/data/config`) */
  dockerConfigDir?: string;
  /** Host override when SnowLuma listens on `0.0.0.0` / `::` (default `127.0.0.1`) */
  hostOverride?: string;
  /** Optional port override for host-mapped Docker ports */
  portOverride?: number;
}

function normalizeDialHost(host: string | undefined, override?: string): string {
  if (override?.trim()) return override.trim();
  const h = (host ?? "").trim();
  if (!h || h === "0.0.0.0" || h === "::" || h === "[::]") {
    return "127.0.0.1";
  }
  return h;
}

function normalizePath(p: string | undefined): string {
  const s = (p ?? "/").trim();
  if (!s) return "/";
  return s.startsWith("/") ? s : `/${s}`;
}

function buildUrl(
  scheme: "ws" | "http",
  host: string,
  port: number,
  urlPath: string,
): string {
  const safeHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${scheme}://${safeHost}:${port}${urlPath}`;
}

function tryReadJsonFile(filePath: string): SnowLumaRawOneBotConfig | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as SnowLumaRawOneBotConfig;
  } catch {
    return null;
  }
}

function tryReadDockerJson(
  container: string,
  containerPath: string,
): SnowLumaRawOneBotConfig | null {
  try {
    const out = execFileSync("docker", ["exec", container, "cat", containerPath], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(out) as SnowLumaRawOneBotConfig;
  } catch {
    return null;
  }
}

function listDockerConfigFiles(container: string, dir: string): string[] {
  try {
    const out = execFileSync("docker", ["exec", container, "ls", "-1", dir], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function mergeSnowLumaConfigs(
  globalCfg: SnowLumaRawOneBotConfig | null,
  perUinCfg: SnowLumaRawOneBotConfig | null,
): SnowLumaRawOneBotConfig | null {
  if (!globalCfg && !perUinCfg) return null;
  if (!perUinCfg) return globalCfg;
  if (!globalCfg || perUinCfg.mode === "snapshot") return perUinCfg;
  return {
    ...globalCfg,
    ...perUinCfg,
    networks: {
      wsServers:
        perUinCfg.networks?.wsServers?.length
          ? perUinCfg.networks.wsServers
          : globalCfg.networks?.wsServers,
      httpServers:
        perUinCfg.networks?.httpServers?.length
          ? perUinCfg.networks.httpServers
          : globalCfg.networks?.httpServers,
    },
  };
}

function pickWsServer(
  servers: SnowLumaWsServerEntry[] | undefined,
  adapterName?: string,
): SnowLumaWsServerEntry | undefined {
  if (!servers?.length) return undefined;
  if (adapterName) {
    const byName = servers.find((s) => s.name === adapterName);
    if (byName) return byName;
  }
  return (
    servers.find((s) => (s.role ?? "Universal").toLowerCase() === "universal") ??
    servers[0]
  );
}

/**
 * Resolves SnowLuma's OneBot WebSocket/HTTP endpoint and accessToken from:
 * 1. Explicit `url` + `token` (highest priority),
 * 2. Local `configFile` / `configDir` (`onebot_<uin>.json` + `onebot.json`), or
 * 3. Running Docker container `dockerContainer` (`/app/data/config/onebot_<uin>.json`).
 */
export function resolveSnowLumaEndpoint(
  opts: SnowLumaDiscoveryOptions,
): ResolvedSnowLumaEndpoint {
  let detectedUin = opts.uin?.trim() || undefined;
  let merged: SnowLumaRawOneBotConfig | null = null;
  let source = "explicit";

  if (opts.configFile?.trim()) {
    const abs = path.resolve(expandHomePath(opts.configFile.trim()));
    const perUin = tryReadJsonFile(abs);
    const m = /^onebot_(\d+)\.json$/.exec(path.basename(abs));
    if (m && !detectedUin) detectedUin = m[1];
    const siblingGlobal =
      path.basename(abs) !== "onebot.json"
        ? tryReadJsonFile(path.join(path.dirname(abs), "onebot.json"))
        : null;
    merged = mergeSnowLumaConfigs(siblingGlobal, perUin);
    source = abs;
  } else if (opts.configDir?.trim()) {
    const dir = path.resolve(expandHomePath(opts.configDir.trim()));
    if (existsSync(dir)) {
      const files = readdirSync(dir);
      if (!detectedUin) {
        const matchFile = files
          .filter((f) => /^onebot_\d+\.json$/.test(f))
          .sort()[0];
        if (matchFile) {
          detectedUin = /^onebot_(\d+)\.json$/.exec(matchFile)?.[1];
        }
      }
      const globalCfg = tryReadJsonFile(path.join(dir, "onebot.json"));
      const perUinCfg = detectedUin
        ? tryReadJsonFile(path.join(dir, `onebot_${detectedUin}.json`))
        : null;
      merged = mergeSnowLumaConfigs(globalCfg, perUinCfg);
      source = detectedUin
        ? path.join(dir, `onebot_${detectedUin}.json`)
        : path.join(dir, "onebot.json");
    }
  } else if (opts.dockerContainer?.trim()) {
    const container = opts.dockerContainer.trim();
    const cDir = (opts.dockerConfigDir?.trim() || "/app/data/config").replace(
      /\/+$/,
      "",
    );
    const files = listDockerConfigFiles(container, cDir);
    if (!detectedUin) {
      const matchFile = files
        .filter((f) => /^onebot_\d+\.json$/.test(f))
        .sort()[0];
      if (matchFile) {
        detectedUin = /^onebot_(\d+)\.json$/.exec(matchFile)?.[1];
      }
    }
    const globalCfg = tryReadDockerJson(container, `${cDir}/onebot.json`);
    const perUinCfg = detectedUin
      ? tryReadDockerJson(container, `${cDir}/onebot_${detectedUin}.json`)
      : null;
    merged = mergeSnowLumaConfigs(globalCfg, perUinCfg);
    source = `docker://${container}${cDir}/${detectedUin ? `onebot_${detectedUin}.json` : "onebot.json"}`;
  }

  const wsEntry = pickWsServer(merged?.networks?.wsServers, opts.adapterName);
  const httpEntry = merged?.networks?.httpServers?.[0];

  const wsUrl =
    opts.url?.trim() ||
    (wsEntry?.port
      ? buildUrl(
          "ws",
          normalizeDialHost(wsEntry.host, opts.hostOverride),
          opts.portOverride ?? wsEntry.port,
          normalizePath(wsEntry.path),
        )
      : undefined);

  const wsAccessToken = opts.token?.trim() || wsEntry?.accessToken?.trim() || undefined;

  const httpUrl =
    opts.httpUrl?.trim() ||
    (httpEntry?.port
      ? buildUrl(
          "http",
          normalizeDialHost(httpEntry.host, opts.hostOverride),
          httpEntry.port,
          normalizePath(httpEntry.path),
        )
      : undefined);

  const httpAccessToken =
    opts.token?.trim() || httpEntry?.accessToken?.trim() || wsAccessToken;

  return {
    uin: detectedUin,
    wsUrl,
    wsAccessToken,
    httpUrl,
    httpAccessToken,
    source,
  };
}

export function sanitizeEndpointUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.searchParams.has("access_token")) {
      u.searchParams.set("access_token", "***");
    }
    return u.toString();
  } catch {
    return rawUrl;
  }
}
