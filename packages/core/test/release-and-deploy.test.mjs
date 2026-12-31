import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  formatReleaseBadge,
  readReleaseProvenance,
  RELEASE_MANIFEST_FILENAME,
  TASKS_BRIDGE_CONTRACT,
  TASKS_BRIDGE_CONTRACT_VERSION,
} from "../dist/index.js";
import {
  assertSafeReleasePaths,
  checkNsherdrProtocol,
  isForbiddenReleasePath,
  readGitSourceInfo,
  runCli,
  scanTrackedFilesForSecrets,
} from "../../../deploy/deploy-fleet.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function initFixtureGitRepo(dir) {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@megrez.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Megrez Test"], { cwd: dir });
}

function createMinimalDeployFixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "megrez-deploy-test-"));
  const repoDir = path.join(base, "repo");
  const runtimeDir = path.join(base, "runtime");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });

  initFixtureGitRepo(repoDir);

  writeFileSync(path.join(repoDir, ".gitignore"), "dist/\n.megrez-release.json\npackages/koishi-plugin-x/\n");
  writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "megrez-fixture", private: true }));
  writeFileSync(path.join(repoDir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - apps/*\n");
  writeFileSync(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

  const pkgs = ["packages/core", "apps/cli", "apps/gateway"];
  for (const pkg of pkgs) {
    mkdirSync(path.join(repoDir, pkg, "src"), { recursive: true });
    mkdirSync(path.join(repoDir, pkg, "dist"), { recursive: true });
    writeFileSync(path.join(repoDir, pkg, "package.json"), JSON.stringify({ name: pkg, version: "0.1.0" }));
    writeFileSync(path.join(repoDir, pkg, "src", "index.ts"), `export const pkg = "${pkg}";\n`);
    writeFileSync(path.join(repoDir, pkg, "dist", "index.js"), `export const pkg = "${pkg}";\n`);
  }
  mkdirSync(path.join(repoDir, "skills/megrez"), { recursive: true });
  writeFileSync(path.join(repoDir, "skills/megrez/SKILL.md"), "# Megrez Skill\n");

  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "chore: initial fixture"], { cwd: repoDir });

  // Pre-populate runtime directory with node-specific koishi-plugin-x, node_modules, and a stale dist file
  mkdirSync(path.join(runtimeDir, "packages/koishi-plugin-x/lib"), { recursive: true });
  writeFileSync(
    path.join(runtimeDir, "packages/koishi-plugin-x/package.json"),
    JSON.stringify({ name: "koishi-plugin-x", version: "0.0.14" }),
  );
  writeFileSync(path.join(runtimeDir, "packages/koishi-plugin-x/lib/index.js"), "export const x = 14;\n");

  mkdirSync(path.join(runtimeDir, "node_modules/some-dep"), { recursive: true });
  writeFileSync(path.join(runtimeDir, "node_modules/some-dep/index.js"), "module.exports = 'keep';\n");

  mkdirSync(path.join(runtimeDir, "packages/core/dist"), { recursive: true });
  writeFileSync(path.join(runtimeDir, "packages/core/dist/stale-old.js"), "// should be removed\n");

  const inventoryPath = path.join(base, "fleet-hosts.json");
  writeFileSync(
    inventoryPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        canonicalRepo: "https://github.com/Mieluoxxx/Megrez",
        defaultTargets: ["sim-tuf"],
        workerPackages: pkgs,
        controlPlanePackages: ["packages/core", "apps/gateway"],
        hosts: {
          "sim-tuf": {
            id: "sim-tuf",
            role: "worker",
            transport: "local",
            runtimeDir,
            serviceManager: "none",
            serviceUnit: "none",
            preservedPaths: ["packages/koishi-plugin-x/package.json"],
          },
        },
      },
      null,
      2,
    ),
  );

  return { base, repoDir, runtimeDir, inventoryPath };
}

test("release provenance reader handles valid, missing, and invalid manifests", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "megrez-prov-"));
  try {
    assert.equal(readReleaseProvenance(dir), null);
    assert.match(formatReleaseBadge(null), /untracked/);
    assert.equal(TASKS_BRIDGE_CONTRACT_VERSION, 2);
    assert.equal(TASKS_BRIDGE_CONTRACT.initialStatus, "todo");
    assert.deepEqual([...TASKS_BRIDGE_CONTRACT.disallowedStatuses], ["backlog"]);

    writeFileSync(path.join(dir, RELEASE_MANIFEST_FILENAME), "{bad json");
    assert.equal(readReleaseProvenance(dir), null);

    writeFileSync(
      path.join(dir, RELEASE_MANIFEST_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        repo: "https://github.com/Mieluoxxx/Megrez",
        commit: "1f89dca1e36b9d164429415365e9aedb7df9b243",
        shortCommit: "1f89dca",
        branch: "main",
        dirty: false,
        builtAt: "2026-12-28T09:00:00.000Z",
        hostId: "mbp",
        tasksBridgeContractVersion: 2,
      }),
    );

    const parsed = readReleaseProvenance(dir);
    assert.ok(parsed);
    assert.equal(parsed.shortCommit, "1f89dca");
    assert.equal(parsed.hostId, "mbp");
    assert.equal(parsed.tasksBridgeContractVersion, 2);
    assert.match(formatReleaseBadge(parsed), /1f89dca \(main\) · host=mbp/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy path allowlist and secret guard block credentials, node_modules, and koishi-plugin-x", () => {
  assert.equal(isForbiddenReleasePath("packages/core/dist/index.js"), false);
  assert.equal(isForbiddenReleasePath("deploy/env.example"), false);
  assert.equal(isForbiddenReleasePath("skills/megrez"), false);

  for (const bad of [
    ".env",
    ".env.local",
    "megrez.yml",
    "control-plane.json",
    "packages/koishi-plugin-x/package.json",
    "node_modules/koishi/index.js",
    ".git/HEAD",
    "certs/server.key",
    "../escape",
  ]) {
    assert.equal(isForbiddenReleasePath(bad), true, `expected ${bad} to be forbidden`);
  }

  assert.throws(() => assertSafeReleasePaths(["packages/core/dist", "packages/koishi-plugin-x"]));

  const dir = mkdtempSync(path.join(os.tmpdir(), "megrez-secret-"));
  try {
    writeFileSync(path.join(dir, "leak.json"), JSON.stringify({ token: "sk_owner_1234567890abcdef" }));
    assert.throws(
      () => scanTrackedFilesForSecrets(dir, ["leak.json"]),
      /live Megrez credential pattern/,
    );
    assert.throws(
      () => scanTrackedFilesForSecrets(dir, ["megrez.yml"]),
      /forbidden\/secret file/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy-fleet refuses dirty Git working tree unless --allow-dirty is passed", () => {
  const { base, repoDir } = createMinimalDeployFixture();
  try {
    const clean = readGitSourceInfo(repoDir);
    assert.equal(clean.dirty, false);

    writeFileSync(path.join(repoDir, "uncommitted.txt"), "dirty\n");
    assert.throws(() => readGitSourceInfo(repoDir), /dirty Git working tree/);

    const allowed = readGitSourceInfo(repoDir, { allowDirty: true });
    assert.equal(allowed.dirty, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("idempotent deploy preserves koishi-plugin-x & node_modules, cleans stale dist, and detects runtime drift", async () => {
  const { base, repoDir, runtimeDir, inventoryPath } = createMinimalDeployFixture();
  try {
    const deployArgs = [
      "--source-dir",
      repoDir,
      "--inventory",
      inventoryPath,
      "--only",
      "sim-tuf",
      "--skip-build",
      "--skip-tests",
      "--no-restart",
      "--json",
    ];

    // Run deploy TWICE to prove idempotency
    assert.equal(await runCli(deployArgs), 0);
    assert.equal(await runCli(deployArgs), 0);

    // Stale dist file removed, fresh dist deployed
    assert.equal(existsSync(path.join(runtimeDir, "packages/core/dist/stale-old.js")), false);
    assert.equal(
      readFileSync(path.join(runtimeDir, "packages/core/dist/index.js"), "utf8"),
      'export const pkg = "packages/core";\n',
    );

    // Node-specific koishi-plugin-x & node_modules preserved completely untouched
    assert.equal(
      readFileSync(path.join(runtimeDir, "packages/koishi-plugin-x/lib/index.js"), "utf8"),
      "export const x = 14;\n",
    );
    assert.equal(
      readFileSync(path.join(runtimeDir, "node_modules/some-dep/index.js"), "utf8"),
      "module.exports = 'keep';\n",
    );

    // Release provenance manifest stamped with exact commit
    const manifest = readReleaseProvenance(runtimeDir);
    assert.ok(manifest);
    assert.equal(manifest.hostId, "sim-tuf");
    assert.equal(manifest.dirty, false);
    assert.equal(manifest.tasksBridgeContractVersion, TASKS_BRIDGE_CONTRACT_VERSION);

    // Verify mode passes cleanly
    const verifyArgs = [
      "--verify",
      "--source-dir",
      repoDir,
      "--inventory",
      inventoryPath,
      "--only",
      "sim-tuf",
      "--json",
    ];
    assert.equal(await runCli(verifyArgs), 0);

    // Simulate an unversioned manual hot-edit directly inside runtime dist/ -> verify MUST fail
    writeFileSync(
      path.join(runtimeDir, "packages/core/dist/index.js"),
      'export const pkg = "untracked-hot-edit";\n',
    );
    assert.equal(await runCli(verifyArgs), 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("checkNsherdrProtocol validates Megrez tasks-bridge contract against live Unix socket", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "megrez-proto-"));
  const sockPath = path.join(dir, "nsherdr.sock");
  let nextResponse = { ok: true, result: [{ number: 36, status: "in_progress" }] };

  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\n")) return;
      socket.write(`${JSON.stringify(nextResponse)}\n`);
      socket.end();
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const okRes = await checkNsherdrProtocol({ repoRoot: REPO_ROOT, socketPath: sockPath });
    assert.equal(okRes.ok, true, `expected protocol check pass, got issues: ${okRes.issues.join("; ")}`);
    assert.equal(okRes.checks.megrezSourceOk, true);
    assert.equal(okRes.checks.socketReachable, true);
    assert.equal(okRes.checks.tasksCount, 1);

    nextResponse = { ok: true, result: [{ number: 99, status: "backlog" }] };
    const backlogRes = await checkNsherdrProtocol({ repoRoot: REPO_ROOT, socketPath: sockPath });
    assert.equal(backlogRes.ok, false);
    assert.ok(backlogRes.issues.some((m) => m.includes("backlog")));

    nextResponse = { ok: false, error: "protocol mismatch" };
    const errRes = await checkNsherdrProtocol({ repoRoot: REPO_ROOT, socketPath: sockPath });
    assert.equal(errRes.ok, false);
    assert.ok(errRes.issues.some((m) => m.includes("protocol mismatch")));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
