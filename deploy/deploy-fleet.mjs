#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_MANIFEST_FILENAME = ".megrez-release.json";
export const TASKS_BRIDGE_CONTRACT_VERSION = 2;

const FORBIDDEN_PATH_PATTERNS = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)megrez\.ya?ml$/i,
  /(^|\/)control-plane\.json$/i,
  /(^|\/)config\.json$/i,
  /(^|\/)\.megrez(\/|$)/,
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.git(\/|$)/,
  /(^|\/)koishi-plugin-x(\/|$)/,
  /\.(pem|key)$/i,
];

const ALLOWED_ENV_EXCEPTIONS = [/(^|\/)env\.example$/, /(^|\/)\.env\.example$/];

const FORBIDDEN_SECRET_VALUE_PATTERNS = [
  /\bsk_owner_[A-Za-z0-9_-]{8,}\b/,
  /\bsk_machine_[A-Za-z0-9_-]{8,}\b/,
];

const KEY_ARTIFACT_PATHS_WORKER = [
  "packages/core/dist/index.js",
  "packages/core/dist/tasks-bridge.js",
  "packages/channel-telegram/dist/index.js",
  "packages/channel-snowluma/dist/index.js",
  "packages/plugin-obscura/dist/index.js",
  "packages/plugin-x/dist/index.js",
  "apps/cli/dist/index.js",
  "apps/gateway/dist/index.js",
];

const KEY_ARTIFACT_PATHS_CP = [
  "packages/core/dist/index.js",
  "apps/gateway/dist/control-plane-cli.js",
];

export function defaultRepoRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

export function expandHome(p, homeDir = os.homedir()) {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function isForbiddenReleasePath(relPath) {
  const norm = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("..")) return true;
  if (ALLOWED_ENV_EXCEPTIONS.some((re) => re.test(norm))) return false;
  return FORBIDDEN_PATH_PATTERNS.some((re) => re.test(norm));
}

export function assertSafeReleasePaths(paths) {
  const violations = [];
  for (const rel of paths) {
    if (isForbiddenReleasePath(rel)) {
      violations.push(rel);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Forbidden path(s) in release allowlist: ${violations.join(", ")}`);
  }
}

export function loadInventory(inventoryPath) {
  const raw = JSON.parse(readFileSync(inventoryPath, "utf8"));
  if (!raw || typeof raw !== "object" || !raw.hosts || typeof raw.hosts !== "object") {
    throw new Error(`Invalid fleet inventory at ${inventoryPath}`);
  }
  return raw;
}

export function readGitSourceInfo(repoRoot, { allowDirty = false } = {}) {
  const gitCheck = spawnSync("git", ["-C", repoRoot, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
  });
  if (gitCheck.status !== 0 || gitCheck.stdout.trim() !== "true") {
    if (!allowDirty) {
      throw new Error(
        `Source directory ${repoRoot} is not a Git repository. Deploy from the canonical Git SSOT (or pass --allow-dirty for isolated testing).`,
      );
    }
    return {
      repo: "non-git-source",
      commit: "0000000000000000000000000000000000000000",
      shortCommit: "0000000",
      branch: "detached",
      dirty: true,
      trackedFiles: [],
    };
  }

  const commit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const shortCommit = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short=7", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const branch = execFileSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const remoteRes = spawnSync("git", ["-C", repoRoot, "remote", "get-url", "origin"], {
    encoding: "utf8",
  });
  const repo =
    remoteRes.status === 0 && remoteRes.stdout.trim()
      ? remoteRes.stdout.trim()
      : "https://github.com/Mieluoxxx/Megrez";

  const statusOut = execFileSync("git", ["-C", repoRoot, "status", "--porcelain"], {
    encoding: "utf8",
  }).trim();
  const dirty = statusOut.length > 0;
  if (dirty && !allowDirty) {
    const sample = statusOut.split("\n").slice(0, 8).join("\n");
    throw new Error(
      `Refusing to deploy from dirty Git working tree at ${repoRoot}. Commit or stash changes first (or pass --allow-dirty explicitly).\n${sample}`,
    );
  }

  const trackedOut = execFileSync("git", ["-C", repoRoot, "ls-files"], {
    encoding: "utf8",
  });
  const trackedFiles = trackedOut
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  return { repo, commit, shortCommit, branch, dirty, trackedFiles };
}

export function scanTrackedFilesForSecrets(repoRoot, trackedFiles) {
  const forbiddenTracked = [];
  for (const rel of trackedFiles) {
    if (isForbiddenReleasePath(rel)) {
      forbiddenTracked.push(rel);
    }
  }
  if (forbiddenTracked.length > 0) {
    throw new Error(
      `Refusing to deploy: forbidden/secret file(s) are tracked in Git: ${forbiddenTracked.join(", ")}`,
    );
  }

  const secretHits = [];
  for (const rel of trackedFiles) {
    if (!/\.(json|ya?ml|sh|mjs|ts|env)$/i.test(rel)) continue;
    if (rel.includes("/test/") || rel.endsWith(".test.mjs")) continue;
    const full = path.join(repoRoot, rel);
    if (!existsSync(full)) continue;
    const st = statSync(full);
    if (!st.isFile() || st.size > 512 * 1024) continue;
    const text = readFileSync(full, "utf8");
    for (const pattern of FORBIDDEN_SECRET_VALUE_PATTERNS) {
      if (pattern.test(text)) {
        secretHits.push(`${rel} matched ${pattern}`);
      }
    }
  }
  if (secretHits.length > 0) {
    throw new Error(`Refusing to deploy: live Megrez credential pattern found in tracked files: ${secretHits.join("; ")}`);
  }
}

export function collectReleasePaths(repoRoot, role, inventory, { allowMissingDist = false } = {}) {
  const pkgs = role === "control-plane" ? inventory.controlPlanePackages : inventory.workerPackages;
  const relPaths = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"];

  for (const pkg of pkgs) {
    const pkgJson = `${pkg}/package.json`;
    const distDir = `${pkg}/dist`;
    if (!existsSync(path.join(repoRoot, pkgJson))) {
      throw new Error(`Missing package manifest: ${pkgJson}`);
    }
    if (!allowMissingDist && !existsSync(path.join(repoRoot, distDir))) {
      throw new Error(`Missing built dist directory: ${distDir} (run pnpm -r build first)`);
    }
    relPaths.push(pkgJson, distDir);
  }

  if (role === "worker" && existsSync(path.join(repoRoot, "skills/megrez"))) {
    relPaths.push("skills/megrez");
  }

  assertSafeReleasePaths(relPaths);
  return { relPaths, pkgs };
}

export function buildReleaseManifest(repoRoot, gitInfo, role, hostId) {
  const keyPaths = role === "control-plane" ? KEY_ARTIFACT_PATHS_CP : KEY_ARTIFACT_PATHS_WORKER;
  const artifactsSha256 = {};
  for (const rel of keyPaths) {
    const full = path.join(repoRoot, rel);
    if (existsSync(full)) {
      artifactsSha256[rel] = sha256File(full);
    }
  }
  const lockfilePath = path.join(repoRoot, "pnpm-lock.yaml");
  const lockfileSha256 = existsSync(lockfilePath) ? sha256File(lockfilePath) : undefined;
  const now = new Date().toISOString();

  return {
    schemaVersion: 1,
    repo: gitInfo.repo,
    commit: gitInfo.commit,
    shortCommit: gitInfo.shortCommit,
    branch: gitInfo.branch,
    dirty: gitInfo.dirty,
    builtAt: now,
    deployedAt: now,
    deployedBy: os.hostname(),
    hostId,
    tasksBridgeContractVersion: TASKS_BRIDGE_CONTRACT_VERSION,
    ...(lockfileSha256 ? { lockfileSha256 } : {}),
    artifactsSha256,
  };
}

export function buildReleaseTarball(repoRoot, relPaths, manifest, tarOutputPath) {
  assertSafeReleasePaths(relPaths);
  const stageDir = mkdtempSync(path.join(os.tmpdir(), "megrez-release-stage-"));
  try {
    for (const rel of relPaths) {
      const src = path.join(repoRoot, rel);
      const dst = path.join(stageDir, rel);
      mkdirSync(path.dirname(dst), { recursive: true });
      cpSync(src, dst, { recursive: true });
    }
    writeFileSync(
      path.join(stageDir, RELEASE_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );

    const tarArgs = ["-cf", tarOutputPath, "-C", stageDir, RELEASE_MANIFEST_FILENAME, ...relPaths];
    const res = spawnSync("tar", tarArgs, {
      encoding: "utf8",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    if (res.status !== 0) {
      throw new Error(`tar packaging failed: ${res.stderr || res.stdout}`);
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function buildRemoteShellBootstrap() {
  return [
    "set -eu",
    'hash_file() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk \'{print $1}\'; else shasum -a 256 "$1" | awk \'{print $1}\'; fi; }',
    'setup_systemd_user() { UID_NUM="$(id -u)"; export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"; if [ -S "$XDG_RUNTIME_DIR/bus" ]; then export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"; fi; }',
  ].join("\n");
}

function buildApplyScript(host, pkgs, manifest, { restart = true } = {}) {
  const dirExpr = host.runtimeDir.startsWith("~/")
    ? `"$HOME/${host.runtimeDir.slice(2)}"`
    : shellQuote(host.runtimeDir);
  const cleanTargets = pkgs.map((p) => `${p}/dist`);
  if (host.role === "worker") cleanTargets.push("skills/megrez");
  const preserved = host.preservedPaths ?? [];

  const lines = [
    buildRemoteShellBootstrap(),
    `TARGET_DIR=${dirExpr}`,
    'mkdir -p "$TARGET_DIR"',
  ];

  // Snapshot preserved paths before extraction so we prove nothing was deleted or modified
  for (let i = 0; i < preserved.length; i++) {
    const rel = preserved[i];
    lines.push(`PRES_PATH_${i}="$TARGET_DIR/${rel}"`);
    lines.push(`PRES_BEFORE_${i}=""`);
    lines.push(`if [ -f "$PRES_PATH_${i}" ]; then PRES_BEFORE_${i}="$(hash_file "$PRES_PATH_${i}")"; fi`);
  }

  // Detect dependency lockfile drift before overwriting
  if (manifest.lockfileSha256) {
    lines.push('LOCK_BEFORE=""');
    lines.push('if [ -f "$TARGET_DIR/pnpm-lock.yaml" ]; then LOCK_BEFORE="$(hash_file "$TARGET_DIR/pnpm-lock.yaml")"; fi');
  }

  // Clean ONLY allowlisted first-party dist/ & skills/megrez (never node_modules or koishi-plugin-x)
  for (const rel of cleanTargets) {
    lines.push(`rm -rf "$TARGET_DIR/${rel}"`);
  }

  lines.push('tar -C "$TARGET_DIR" -xf -');

  if (manifest.lockfileSha256) {
    lines.push(
      `if [ -n "$LOCK_BEFORE" ] && [ "$LOCK_BEFORE" != ${shellQuote(manifest.lockfileSha256)} ]; then echo "LOCKFILE_DRIFT=1"; else echo "LOCKFILE_DRIFT=0"; fi`,
    );
  }

  // Verify preserved paths survived untouched
  for (let i = 0; i < preserved.length; i++) {
    const rel = preserved[i];
    lines.push(
      `if [ -n "$PRES_BEFORE_${i}" ]; then`,
      `  if [ ! -f "$PRES_PATH_${i}" ]; then echo "PRESERVED_PATH_MISSING=${rel}" >&2; exit 41; fi`,
      `  PRES_AFTER_${i}="$(hash_file "$PRES_PATH_${i}")"`,
      `  if [ "$PRES_AFTER_${i}" != "$PRES_BEFORE_${i}" ]; then echo "PRESERVED_PATH_MODIFIED=${rel}" >&2; exit 42; fi`,
      `  echo "PRESERVED_OK=${rel}"`,
      `fi`,
    );
  }

  if (restart) {
    if (host.serviceManager === "launchd") {
      lines.push(
        'UID_NUM="$(id -u)"',
        `launchctl kickstart -k "gui/$UID_NUM/${host.serviceUnit}"`,
        "sleep 1",
        `launchctl print "gui/$UID_NUM/${host.serviceUnit}" | grep -E "state =|pid =" | head -n 4`,
      );
    } else if (host.serviceManager === "systemd-user") {
      lines.push(
        "setup_systemd_user",
        `systemctl --user restart ${shellQuote(host.serviceUnit)}`,
        "sleep 1",
        `STATE="$(systemctl --user is-active ${shellQuote(host.serviceUnit)})"`,
        'echo "SERVICE_STATE=$STATE"',
        '[ "$STATE" = "active" ]',
      );
    } else if (host.serviceManager === "systemd-system") {
      lines.push(
        `systemctl restart ${shellQuote(host.serviceUnit)}`,
        "sleep 1",
        `STATE="$(systemctl is-active ${shellQuote(host.serviceUnit)})"`,
        'echo "SERVICE_STATE=$STATE"',
        '[ "$STATE" = "active" ]',
      );
    }
  } else {
    lines.push('echo "SERVICE_STATE=skipped"');
  }

  lines.push(`echo "DEPLOY_DONE=${host.id}"`);
  return lines.join("\n");
}

function buildVerifyScript(host, artifactKeys) {
  const dirExpr = host.runtimeDir.startsWith("~/")
    ? `"$HOME/${host.runtimeDir.slice(2)}"`
    : shellQuote(host.runtimeDir);
  const preserved = host.preservedPaths ?? [];

  const lines = [
    buildRemoteShellBootstrap(),
    `TARGET_DIR=${dirExpr}`,
    `if [ -f "$TARGET_DIR/${RELEASE_MANIFEST_FILENAME}" ]; then echo "__MANIFEST_BEGIN__"; cat "$TARGET_DIR/${RELEASE_MANIFEST_FILENAME}"; echo "__MANIFEST_END__"; else echo "__MANIFEST_MISSING__"; fi`,
  ];

  for (const rel of artifactKeys) {
    lines.push(
      `if [ -f "$TARGET_DIR/${rel}" ]; then echo "ARTIFACT ${rel} $(hash_file "$TARGET_DIR/${rel}")"; else echo "ARTIFACT ${rel} MISSING"; fi`,
    );
  }

  for (const rel of preserved) {
    lines.push(
      `if [ -f "$TARGET_DIR/${rel}" ]; then echo "PRESERVED ${rel} OK"; else echo "PRESERVED ${rel} MISSING"; fi`,
    );
  }

  if (host.serviceManager === "launchd") {
    lines.push(
      'UID_NUM="$(id -u)"',
      `if launchctl print "gui/$UID_NUM/${host.serviceUnit}" 2>/dev/null | grep -q "state = running"; then echo "SERVICE active"; else echo "SERVICE inactive"; fi`,
    );
  } else if (host.serviceManager === "systemd-user") {
    lines.push(
      "setup_systemd_user",
      `STATE="$(systemctl --user is-active ${shellQuote(host.serviceUnit)} 2>/dev/null || echo inactive)"`,
      'echo "SERVICE $STATE"',
    );
  } else if (host.serviceManager === "systemd-system") {
    lines.push(
      `STATE="$(systemctl is-active ${shellQuote(host.serviceUnit)} 2>/dev/null || echo inactive)"`,
      'echo "SERVICE $STATE"',
    );
  } else {
    lines.push('echo "SERVICE none"');
  }

  return lines.join("\n");
}

function runHostShell(host, script, { stdinBuffer = null, timeoutMs = 45_000 } = {}) {
  if (host.transport === "local") {
    return spawnSync("sh", ["-c", script], {
      input: stdinBuffer ?? undefined,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  const sshTarget = host.sshHost || host.id;
  return spawnSync(
    "ssh",
    ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", sshTarget, "sh", "-s"],
    {
      input: stdinBuffer ? Buffer.concat([Buffer.from(""), stdinBuffer]) : script,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

function runHostApply(host, script, tarBuffer, timeoutMs = 60_000) {
  if (host.transport === "local") {
    return spawnSync("sh", ["-c", script], {
      input: tarBuffer,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  const sshTarget = host.sshHost || host.id;
  // Pass script as command arg so stdin carries the raw release tarball cleanly
  return spawnSync(
    "ssh",
    ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", sshTarget, script],
    {
      input: tarBuffer,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

export function parseVerifyOutput(stdout, { expectedCommit = null, expectedArtifacts = {} } = {}) {
  const issues = [];
  let manifest = null;

  if (stdout.includes("__MANIFEST_MISSING__")) {
    issues.push(`missing ${RELEASE_MANIFEST_FILENAME}`);
  } else {
    const start = stdout.indexOf("__MANIFEST_BEGIN__");
    const end = stdout.indexOf("__MANIFEST_END__");
    if (start !== -1 && end !== -1 && end > start) {
      const jsonText = stdout.slice(start + "__MANIFEST_BEGIN__".length, end).trim();
      try {
        manifest = JSON.parse(jsonText);
      } catch {
        issues.push(`invalid JSON in ${RELEASE_MANIFEST_FILENAME}`);
      }
    } else {
      issues.push(`unreadable ${RELEASE_MANIFEST_FILENAME}`);
    }
  }

  const artifacts = {};
  const preserved = {};
  let service = "unknown";

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("ARTIFACT ")) {
      const [, rel, hash] = line.split(/\s+/);
      if (rel) artifacts[rel] = hash ?? "MISSING";
    } else if (line.startsWith("PRESERVED ")) {
      const [, rel, status] = line.split(/\s+/);
      if (rel) preserved[rel] = status ?? "MISSING";
    } else if (line.startsWith("SERVICE ")) {
      service = line.slice("SERVICE ".length).trim();
    }
  }

  if (manifest && expectedCommit && manifest.commit !== expectedCommit) {
    issues.push(`commit mismatch: runtime=${manifest.shortCommit ?? manifest.commit} expected=${expectedCommit.slice(0, 7)}`);
  }

  if (manifest?.artifactsSha256) {
    for (const [rel, recordedHash] of Object.entries(manifest.artifactsSha256)) {
      const actualHash = artifacts[rel];
      if (!actualHash || actualHash === "MISSING") {
        issues.push(`missing artifact ${rel}`);
      } else if (actualHash !== recordedHash) {
        issues.push(`unversioned runtime drift on ${rel} (disk=${actualHash.slice(0, 12)} != manifest=${recordedHash.slice(0, 12)})`);
      }
    }
  }

  for (const [rel, expectedHash] of Object.entries(expectedArtifacts)) {
    const actualHash = artifacts[rel];
    if (actualHash && actualHash !== "MISSING" && actualHash !== expectedHash) {
      issues.push(`artifact differs from SSOT build on ${rel}`);
    }
  }

  for (const [rel, status] of Object.entries(preserved)) {
    if (status !== "OK") {
      issues.push(`preserved path missing: ${rel}`);
    }
  }

  if (service !== "active" && service !== "none") {
    issues.push(`service not active (state=${service})`);
  }

  return {
    ok: issues.length === 0,
    manifest,
    artifacts,
    preserved,
    service,
    issues,
  };
}

export async function checkNsherdrProtocol({
  repoRoot = defaultRepoRoot(),
  socketPath = process.env.NSHERDR_HOME
    ? path.join(process.env.NSHERDR_HOME, "nsherdr.sock")
    : path.join(os.homedir(), ".config", "nsherdr", "nsherdr.sock"),
  timeoutMs = 5_000,
} = {}) {
  const issues = [];
  const checks = {
    contractVersion: TASKS_BRIDGE_CONTRACT_VERSION,
    megrezSourceOk: false,
    socketPath,
    socketReachable: false,
    tasksCount: null,
  };

  // 1. Static contract verification on Megrez tasks-bridge.ts
  const bridgeSrcPath = path.join(repoRoot, "packages/core/src/tasks-bridge.ts");
  if (!existsSync(bridgeSrcPath)) {
    issues.push(`Missing ${bridgeSrcPath}`);
  } else {
    const src = readFileSync(bridgeSrcPath, "utf8");
    const hasTodoDefault = /default:\s*["']todo["']/.test(src);
    const hasExplicitStart = /start:\s*\{[\s\S]{0,120}type:\s*["']boolean["']/.test(src);
    const hasWorkspaceModes = /enum:\s*\["worktree",\s*"local"\]/.test(src);
    const hasLegacyBacklogDefault = /default:\s*["']backlog["']/.test(src);

    if (!hasTodoDefault) issues.push('tasks-bridge.ts missing default initial status "todo"');
    if (!hasExplicitStart) issues.push("tasks-bridge.ts missing boolean `start` parameter");
    if (!hasWorkspaceModes) issues.push('tasks-bridge.ts missing workspaceMode enum ["worktree", "local"]');
    if (hasLegacyBacklogDefault) issues.push('tasks-bridge.ts still contains retired default status "backlog"');
    checks.megrezSourceOk =
      hasTodoDefault && hasExplicitStart && hasWorkspaceModes && !hasLegacyBacklogDefault;
  }

  // 2. Live read-only probe against NSHerdr host control socket
  if (!existsSync(socketPath)) {
    issues.push(`NSHerdr control socket not found at ${socketPath}`);
    return { ok: false, checks, issues };
  }

  const rpcRes = await new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const socket = net.createConnection(socketPath);
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(val);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    socket.on("error", (err) => finish({ ok: false, error: err.message }));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ op: "tasks", payload: { op: "list", payload: {} } })}\n`);
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      try {
        finish(JSON.parse(buf.slice(0, nl).trim()));
      } catch (err) {
        finish({ ok: false, error: `invalid JSON response: ${err.message}` });
      }
    });
    socket.on("end", () => {
      if (!settled) finish({ ok: false, error: "socket closed before response" });
    });
  });

  if (!rpcRes || rpcRes.ok !== true) {
    issues.push(`NSHerdr tasks RPC rejected list probe: ${rpcRes?.error ?? "unknown error"}`);
  } else {
    checks.socketReachable = true;
    const tasks = Array.isArray(rpcRes.result)
      ? rpcRes.result
      : Array.isArray(rpcRes.result?.tasks)
        ? rpcRes.result.tasks
        : null;
    if (!tasks) {
      issues.push("NSHerdr tasks list response missing tasks array");
    } else {
      checks.tasksCount = tasks.length;
      const legacyBacklogTasks = tasks.filter((t) => t && t.status === "backlog");
      if (legacyBacklogTasks.length > 0) {
        issues.push(
          `Found ${legacyBacklogTasks.length} task(s) with retired "backlog" status in NSHerdr host`,
        );
      }
    }
  }

  return { ok: issues.length === 0, checks, issues };
}

export function resolvePnpmBin() {
  const candidates = [
    process.env.PNPM_BIN,
    path.join(os.homedir(), "Library/pnpm/bin/pnpm"),
    path.join(os.homedir(), ".local/share/pnpm/bin/pnpm"),
    path.join(os.homedir(), ".local/bin/pnpm"),
    "/opt/homebrew/bin/pnpm",
    "/usr/local/bin/pnpm",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "pnpm";
}

export function parseCliArgs(argv) {
  const opts = {
    mode: "deploy",
    only: null,
    includeCp: false,
    dryRun: false,
    allowDirty: false,
    skipBuild: false,
    skipTests: false,
    allTests: false,
    noRestart: false,
    json: false,
    sourceDir: defaultRepoRoot(),
    inventoryPath: null,
    nsherdrSocket: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--verify" || arg === "--status") opts.mode = "verify";
    else if (arg === "--check-protocol") opts.mode = "check-protocol";
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--allow-dirty") opts.allowDirty = true;
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--skip-tests") opts.skipTests = true;
    else if (arg === "--all-tests") opts.allTests = true;
    else if (arg === "--no-restart") opts.noRestart = true;
    else if (arg === "--include-cp") opts.includeCp = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--only") {
      opts.only = (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === "--source-dir") {
      opts.sourceDir = path.resolve(argv[++i] ?? "");
    } else if (arg === "--inventory") {
      opts.inventoryPath = path.resolve(argv[++i] ?? "");
    } else if (arg === "--nsherdr-socket") {
      opts.nsherdrSocket = path.resolve(argv[++i] ?? "");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!opts.inventoryPath) {
    const userInventory = path.join(os.homedir(), ".megrez/fleet-hosts.json");
    const repoInventory = path.join(opts.sourceDir, "deploy/fleet-hosts.json");
    opts.inventoryPath = existsSync(userInventory) ? userInventory : repoInventory;
  }
  return opts;
}

function printUsage() {
  console.log(`Usage: deploy/deploy-fleet.sh [options]

Modes:
  (default)                 Build SSOT repo, package allowlisted artifacts, sync hosts, restart services & verify
  --verify | --status       Read-only drift & health audit across selected hosts
  --check-protocol          Verify Megrez tasks-bridge <-> NSHerdr host socket contract compatibility

Options:
  --only <h1,h2,...>        Target subset of hosts (e.g. host-a,worker-1,cp-node)
  --include-cp              Include Control Plane host (role=control-plane) alongside default worker hosts
  --dry-run                 Print manifest, allowlist, and target plan without modifying any host
  --allow-dirty             Allow deploying from dirty/non-git tree (stamps dirty=true in manifest)
  --skip-build              Reuse existing dist/ outputs without running pnpm build/typecheck
  --skip-tests              Skip pre-deploy unit test gate
  --all-tests               Run full packages/core/test/*.test.mjs suite instead of release+protocol gate
  --no-restart              Sync artifacts & manifest without restarting OS service
  --inventory <path>        Override fleet-hosts.json path (defaults to ~/.megrez/fleet-hosts.json or deploy/fleet-hosts.json)
  --source-dir <path>       Override Megrez source repository root
  --nsherdr-socket <path>   Override NSHerdr control socket path for --check-protocol
  --json                    Emit machine-readable JSON summary`);
}

function selectHosts(inventory, opts) {
  let names;
  if (opts.only && opts.only.length > 0) {
    names = opts.only;
  } else {
    names = [...inventory.defaultTargets];
    if (opts.includeCp) {
      for (const [id, host] of Object.entries(inventory.hosts)) {
        if (host?.role === "control-plane" && !names.includes(id)) {
          names.unshift(id);
        }
      }
    }
  }
  const hosts = [];
  for (const name of names) {
    const h = inventory.hosts[name];
    if (!h) {
      throw new Error(
        `Unknown host "${name}". Available hosts: ${Object.keys(inventory.hosts).join(", ")}`,
      );
    }
    hosts.push(h);
  }
  return hosts;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage();
    return 0;
  }

  if (opts.mode === "check-protocol") {
    const result = await checkNsherdrProtocol({
      repoRoot: opts.sourceDir,
      ...(opts.nsherdrSocket ? { socketPath: opts.nsherdrSocket } : {}),
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Protocol check (tasks-bridge v${result.checks.contractVersion}): ${result.ok ? "PASS" : "FAIL"}`,
      );
      console.log(`  Megrez tasks-bridge contract: ${result.checks.megrezSourceOk ? "ok" : "FAIL"}`);
      console.log(
        `  NSHerdr socket (${result.checks.socketPath}): ${result.checks.socketReachable ? `ok (${result.checks.tasksCount} tasks)` : "FAIL"}`,
      );
      for (const issue of result.issues) console.error(`  - ${issue}`);
    }
    return result.ok ? 0 : 1;
  }

  const inventory = loadInventory(opts.inventoryPath);
  const hosts = selectHosts(inventory, opts);

  if (opts.mode === "verify") {
    const gitInfo = readGitSourceInfo(opts.sourceDir, { allowDirty: true });
    const results = [];
    let allOk = true;
    for (const host of hosts) {
      const keyPaths = host.role === "control-plane" ? KEY_ARTIFACT_PATHS_CP : KEY_ARTIFACT_PATHS_WORKER;
      const expectedArtifacts = {};
      for (const rel of keyPaths) {
        const full = path.join(opts.sourceDir, rel);
        if (existsSync(full)) expectedArtifacts[rel] = sha256File(full);
      }
      const script = buildVerifyScript(host, keyPaths);
      const res = runHostShell(host, script);
      if (res.status !== 0) {
        allOk = false;
        results.push({
          host: host.id,
          ok: false,
          issues: [`probe failed (exit=${res.status}): ${(res.stderr || res.stdout).trim()}`],
        });
        continue;
      }
      const parsed = parseVerifyOutput(res.stdout, {
        expectedCommit: gitInfo.commit !== "0000000000000000000000000000000000000000" ? gitInfo.commit : null,
        expectedArtifacts,
      });
      if (!parsed.ok) allOk = false;
      results.push({ host: host.id, ...parsed });
    }

    if (opts.json) {
      console.log(JSON.stringify({ ok: allOk, sourceCommit: gitInfo.shortCommit, results }, null, 2));
    } else {
      console.log(`Megrez Fleet Verify (SSOT ${gitInfo.shortCommit} on ${gitInfo.branch}${gitInfo.dirty ? ", dirty" : ""})`);
      for (const r of results) {
        const commitStr = r.manifest?.shortCommit ?? "untracked";
        console.log(`- ${r.host}: ${r.ok ? "OK" : "DRIFT/FAIL"} (commit=${commitStr}, service=${r.service ?? "unknown"})`);
        for (const issue of r.issues) console.log(`    ! ${issue}`);
      }
    }
    return allOk ? 0 : 1;
  }

  // Deploy mode
  const gitInfo = readGitSourceInfo(opts.sourceDir, { allowDirty: opts.allowDirty });
  scanTrackedFilesForSecrets(opts.sourceDir, gitInfo.trackedFiles);

  if (!opts.skipBuild && !opts.dryRun) {
    const pnpm = resolvePnpmBin();
    console.log("==> Building & typechecking Megrez workspace");
    for (const args of [
      ["-r", "build"],
      ["-r", "typecheck"],
    ]) {
      const r = spawnSync(pnpm, args, { cwd: opts.sourceDir, stdio: "inherit" });
      if (r.status !== 0) {
        throw new Error(`${pnpm} ${args.join(" ")} failed with exit code ${r.status}`);
      }
    }
  }

  if (!opts.skipTests && !opts.dryRun) {
    const testDir = path.join(opts.sourceDir, "packages/core/test");
    if (existsSync(testDir)) {
      const gateTests = [
        "packages/core/test/release-and-deploy.test.mjs",
        "packages/core/test/tasks-bridge.test.mjs",
      ].filter((rel) => existsSync(path.join(opts.sourceDir, rel)));

      if (opts.allTests) {
        console.log("==> Running full core unit test suite");
        const r = spawnSync(
          process.execPath,
          ["--test", "packages/core/test/*.test.mjs"],
          { cwd: opts.sourceDir, shell: true, stdio: "inherit" },
        );
        if (r.status !== 0) {
          throw new Error(`Unit tests failed with exit code ${r.status}`);
        }
      } else if (gateTests.length > 0) {
        console.log(`==> Running release & protocol gate tests (${gateTests.length} file(s))`);
        const r = spawnSync(process.execPath, ["--test", ...gateTests], {
          cwd: opts.sourceDir,
          stdio: "inherit",
        });
        if (r.status !== 0) {
          throw new Error(`Release/protocol gate tests failed with exit code ${r.status}`);
        }
      }
    }
  }

  const summary = [];
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-deploy-tar-"));
  try {
    for (const host of hosts) {
      const { relPaths, pkgs } = collectReleasePaths(opts.sourceDir, host.role, inventory, {
        allowMissingDist: opts.dryRun,
      });
      const manifest = buildReleaseManifest(opts.sourceDir, gitInfo, host.role, host.id);

      if (opts.dryRun) {
        summary.push({
          host: host.id,
          role: host.role,
          transport: host.transport,
          runtimeDir: host.runtimeDir,
          service: `${host.serviceManager}:${host.serviceUnit}`,
          preservedPaths: host.preservedPaths ?? [],
          allowlistCount: relPaths.length,
          commit: manifest.shortCommit,
          dirty: manifest.dirty,
          restart: !opts.noRestart,
        });
        continue;
      }

      console.log(`==> Deploying ${manifest.shortCommit} to ${host.id} (${host.runtimeDir})`);
      const tarPath = path.join(tmpDir, `${host.id}.tar`);
      buildReleaseTarball(opts.sourceDir, relPaths, manifest, tarPath);
      const tarBuffer = readFileSync(tarPath);
      const applyScript = buildApplyScript(host, pkgs, manifest, { restart: !opts.noRestart });
      const res = runHostApply(host, applyScript, tarBuffer);
      if (res.status !== 0) {
        throw new Error(
          `Deploy to ${host.id} failed (exit=${res.status}):\n${res.stdout}\n${res.stderr}`,
        );
      }

      const lockfileDrift = res.stdout.includes("LOCKFILE_DRIFT=1");
      if (lockfileDrift) {
        console.warn(
          `[WARN] pnpm-lock.yaml changed on ${host.id}; ensure runtime node_modules is updated if new dependencies were added.`,
        );
      }

      // Immediate post-deploy verification
      const keyPaths = host.role === "control-plane" ? KEY_ARTIFACT_PATHS_CP : KEY_ARTIFACT_PATHS_WORKER;
      const verifyScript = buildVerifyScript(host, keyPaths);
      const vRes = runHostShell(host, verifyScript);
      if (vRes.status !== 0) {
        throw new Error(`Post-deploy verify failed on ${host.id}: ${vRes.stderr || vRes.stdout}`);
      }
      const parsed = parseVerifyOutput(vRes.stdout, {
        expectedCommit: manifest.commit,
        expectedArtifacts: manifest.artifactsSha256,
      });
      if (!opts.noRestart && !parsed.ok) {
        throw new Error(`Post-deploy verification failed on ${host.id}: ${parsed.issues.join("; ")}`);
      }
      if (opts.noRestart) {
        const nonServiceIssues = parsed.issues.filter((i) => !i.startsWith("service not active"));
        if (nonServiceIssues.length > 0) {
          throw new Error(`Post-deploy verification failed on ${host.id}: ${nonServiceIssues.join("; ")}`);
        }
      }

      summary.push({
        host: host.id,
        ok: true,
        commit: manifest.shortCommit,
        service: parsed.service,
        lockfileDrift,
        preserved: parsed.preserved,
      });
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  if (opts.json) {
    console.log(JSON.stringify({ ok: true, dryRun: opts.dryRun, summary }, null, 2));
  } else if (opts.dryRun) {
    console.log(`Dry-run plan (${gitInfo.shortCommit} on ${gitInfo.branch}${gitInfo.dirty ? ", dirty" : ""}):`);
    for (const row of summary) {
      console.log(
        `- ${row.host} [${row.role}] -> ${row.runtimeDir} (${row.service}, allowlist=${row.allowlistCount}, preserved=${row.preservedPaths.join(",") || "none"})`,
      );
    }
  } else {
    console.log("==> Deployment summary");
    for (const row of summary) {
      console.log(`- ${row.host}: OK (commit=${row.commit}, service=${row.service})`);
    }
  }
  return 0;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`deploy-fleet error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
