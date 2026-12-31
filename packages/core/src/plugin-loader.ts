import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { McpServerConfig } from "@mizar/sdk";
import type { Context, ForkScope, Plugin } from "cordis";

import { Logger } from "./runtime.js";

import { expandHomePath } from "./config.js";

const logger = new Logger("megrez:loader");

export interface LoadedExternalPlugin {
  specifier: string;
  resolvedPath: string;
  fork: ForkScope;
}

function resolveLocalPluginEntry(absDirOrFile: string): string {
  if (!existsSync(absDirOrFile)) {
    throw new Error(`Plugin path does not exist: "${absDirOrFile}"`);
  }
  const pkgPath = path.join(absDirOrFile, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      main?: string;
      module?: string;
      exports?: unknown;
    };
    const mainRel = pkg.main ?? pkg.module;
    if (mainRel) {
      const candidate = path.resolve(absDirOrFile, mainRel);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const name of [
    "lib/index.js",
    "dist/index.js",
    "plugin.mjs",
    "plugin.js",
    "index.mjs",
    "index.js",
    "index.cjs",
  ]) {
    const candidate = path.join(absDirOrFile, name);
    if (existsSync(candidate)) return candidate;
  }
  return absDirOrFile;
}

function isPathLike(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("~/") ||
    specifier.startsWith("file://")
  );
}

/**
 * Dynamically imports a native Megrez/Cordis plugin (ESM or CJS) from either:
 * - a local path (e.g., `./my-plugin`, `../my-plugin`), OR
 * - an npm/workspace package name (e.g., `@megrez/plugin-x`, `@megrez/channel-snowluma`,
 *   or short name like `x` -> `@megrez/plugin-x`, `snowluma` -> `@megrez/channel-snowluma`).
 */
export async function importMegrezPlugin(
  specifier: string,
  baseDir: string,
): Promise<{ plugin: Plugin; resolvedPath: string }> {
  const resolvers = [
    createRequire(path.join(baseDir, "package.json")),
    createRequire(path.join(process.cwd(), "apps/gateway/package.json")),
    createRequire(path.join(process.cwd(), "package.json")),
    createRequire(import.meta.url),
  ];
  const req = resolvers[0]!;

  let resolvedPath: string;
  if (isPathLike(specifier)) {
    const expanded = expandHomePath(specifier);
    const abs = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(baseDir, expanded);
    resolvedPath = resolveLocalPluginEntry(abs);
  } else {
    const candidates = [
      specifier,
      ...(specifier.startsWith("@") || specifier.startsWith("megrez-")
        ? []
        : [
            `@megrez/plugin-${specifier}`,
            `@megrez/channel-${specifier}`,
            `megrez-plugin-${specifier}`,
          ]),
    ];
    let found: string | null = null;
    let lastErr: unknown;
    outer: for (const r of resolvers) {
      for (const c of candidates) {
        try {
          found = r.resolve(c);
          break outer;
        } catch (err) {
          lastErr = err;
        }
      }
    }
    if (!found) {
      throw new Error(
        `Cannot resolve Megrez plugin "${specifier}" from "${baseDir}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      );
    }
    resolvedPath = found;
  }

  let mod: unknown;
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === ".cjs") {
    mod = req(resolvedPath);
  } else {
    try {
      mod = await import(pathToFileURL(resolvedPath).href);
    } catch {
      mod = req(resolvedPath);
    }
  }

  const record = mod as Record<string, unknown>;
  const plugin: unknown =
    typeof record?.apply === "function" || typeof record === "function"
      ? record
      : record?.default &&
          (typeof record.default === "function" ||
            typeof (record.default as Record<string, unknown>).apply === "function")
        ? record.default
        : record;

  if (
    !plugin ||
    (typeof plugin !== "function" &&
      typeof (plugin as Record<string, unknown>).apply !== "function")
  ) {
    throw new Error(
      `Module "${resolvedPath}" is not a valid Megrez/Cordis plugin (missing apply function or default export).`,
    );
  }

  return { plugin: plugin as Plugin, resolvedPath };
}

/**
 * Loads all enabled Megrez/Cordis plugins from the `plugins` config map.
 * Keys starting with `~` are skipped (disabled).
 */
export async function loadPluginsFromConfig(
  ctx: Context,
  pluginsConfig: Record<string, Record<string, unknown> | boolean | null> | undefined,
  baseDir: string,
): Promise<LoadedExternalPlugin[]> {
  if (!pluginsConfig) return [];
  const loaded: LoadedExternalPlugin[] = [];

  for (const [rawKey, rawVal] of Object.entries(pluginsConfig)) {
    if (rawKey.startsWith("~") || rawVal === false) {
      continue;
    }
    // Strip optional `:ident` suffix (e.g. `x:main`) while preserving Windows/path colons
    const specifier = rawKey.includes("://")
      ? rawKey
      : rawKey.replace(/:[a-zA-Z0-9_-]{4,16}$/, "");
    const config =
      rawVal && typeof rawVal === "object" ? { ...rawVal } : {};

    try {
      const { plugin, resolvedPath } = await importMegrezPlugin(specifier, baseDir);
      const fork = ctx.plugin(
        plugin as Plugin.Object<Context, Record<string, unknown>>,
        config,
      );
      loaded.push({ specifier, resolvedPath, fork });
      logger.info(`Loaded Megrez plugin "${specifier}" (${resolvedPath})`);
    } catch (err) {
      logger.error(
        `Failed to load Megrez plugin "${specifier}": ${err instanceof Error ? err.message : String(err)}`,
      );
      ctx.health?.claim(`plugin:${specifier}`, ctx).error(
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return loaded;
}

/**
 * Loads a directory bundle containing `mcp.json` + optional Megrez/Cordis plugin entry.
 * Keeps compatibility with Megrez's 3-in-1 extension directories (`plugin.mjs` + `mcp.json` + `SKILL.md`).
 */
export async function loadMegrezPluginDir(
  ctx: Context,
  dir: string,
): Promise<ForkScope | undefined> {
  const absDir = path.resolve(expandHomePath(dir));

  const mcpPath = path.join(absDir, "mcp.json");
  if (existsSync(mcpPath)) {
    const parsed = JSON.parse(await readFile(mcpPath, "utf8")) as {
      mcpServers?: Record<string, McpServerConfig>;
    };
    if (parsed.mcpServers && Object.keys(parsed.mcpServers).length > 0) {
      const servers = parsed.mcpServers;
      ctx.inject(["mizar"], (scope) => {
        scope.mizar.mcp.setPluginServers(absDir, servers);
        scope.effect(() => () => { scope.mizar.mcp.removePluginServers(absDir); });
      });
    }
  }

  let fork: ForkScope | undefined;
  const entryCandidates = [
    path.join(absDir, "lib/index.js"),
    path.join(absDir, "dist/index.js"),
    path.join(absDir, "plugin.mjs"),
    path.join(absDir, "plugin.js"),
    path.join(absDir, "index.mjs"),
    path.join(absDir, "index.js"),
  ];
  if (entryCandidates.some((p) => existsSync(p))) {
    const { plugin } = await importMegrezPlugin(absDir, absDir);
    fork = ctx.plugin(
      plugin as Plugin.Object<Context, Record<string, unknown>>,
      {},
    );
  }

  return fork;
}
