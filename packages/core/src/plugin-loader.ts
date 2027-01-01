import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { Context, ForkScope, Plugin } from "cordis";

import { Logger } from "./runtime.js";

import { expandHomePath } from "./config.js";

const logger = new Logger("megrez:loader");

export interface LoadedExternalPlugin {
  specifier: string;
  resolvedPath: string;
  fork: ForkScope;
}

function assertNativeEsm(resolvedPath: string): void {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (ext === ".mjs") return;
  if (ext === ".cjs") {
    throw new Error(
      `Plugin "${resolvedPath}" is CommonJS; only native ESM Cordis plugins are supported.`,
    );
  }
  if (ext !== ".js") {
    throw new Error(`Plugin "${resolvedPath}" is not a supported native ESM module.`);
  }
  let dir = path.dirname(resolvedPath);
  while (true) {
    const pkgPath = path.join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { type?: string };
      if (pkg.type === "module") return;
      throw new Error(
        `Plugin "${resolvedPath}" is not a native ESM module (package.json lacks "type": "module").`,
      );
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `Plugin "${resolvedPath}" is not a native ESM module (no ESM package.json found).`,
  );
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
    const mainRel = pkg.module ?? pkg.main;
    if (mainRel) {
      const candidate = path.resolve(absDirOrFile, mainRel);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const name of [
    "lib/index.js",
    "dist/index.js",
    "plugin.mjs",
    "index.mjs",
    "index.js",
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
 * Dynamically imports a native Megrez/Cordis ESM plugin from either:
 * - a local path (e.g., `./my-plugin`, `../my-plugin`), OR
 * - an npm/workspace package name (e.g., `@megrez/plugin-x`).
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

  let resolvedPath: string;
  if (isPathLike(specifier)) {
    if (specifier.startsWith("file://")) {
      resolvedPath = resolveLocalPluginEntry(fileURLToPath(specifier));
    } else {
      const expanded = expandHomePath(specifier);
      const abs = path.isAbsolute(expanded)
        ? expanded
        : path.resolve(baseDir, expanded);
      resolvedPath = resolveLocalPluginEntry(abs);
    }
  } else {
    let found: string | null = null;
    let lastErr: unknown;
    for (const r of resolvers) {
      try {
        found = r.resolve(specifier);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!found) {
      throw new Error(
        `Cannot resolve Megrez plugin "${specifier}" from "${baseDir}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      );
    }
    resolvedPath = found;
  }

  assertNativeEsm(resolvedPath);
  const mod = await import(pathToFileURL(resolvedPath).href);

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
