import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RELEASE_MANIFEST_FILENAME = ".megrez-release.json";

/**
 * Contract version between Megrez `tasks-bridge.ts` and NSHerdr host `tasks` socket RPC.
 * Bump whenever request/response fields or status semantics change across both repos.
 * - v1: legacy default `status: "backlog"`
 * - v2: #27 `status: "todo"` + explicit `start: boolean` + required `workspaceMode: "worktree" | "local"`
 */
export const TASKS_BRIDGE_CONTRACT_VERSION = 2;

export const TASKS_BRIDGE_CONTRACT = {
  version: TASKS_BRIDGE_CONTRACT_VERSION,
  initialStatus: "todo",
  disallowedStatuses: ["backlog"],
  requireExplicitStart: true,
  workspaceModes: ["worktree", "local"],
  supportedOps: ["list", "get", "create", "update", "delete", "finish", "comment", "dep"],
} as const;

export interface MegrezReleaseProvenance {
  schemaVersion: number;
  repo: string;
  commit: string;
  shortCommit: string;
  branch: string;
  dirty: boolean;
  builtAt: string;
  deployedAt?: string;
  deployedBy?: string;
  hostId?: string;
  tasksBridgeContractVersion: number;
  lockfileSha256?: string;
  artifactsSha256?: Record<string, string>;
}

export function resolveMegrezInstallRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // packages/core/dist -> repo/runtime root is 3 levels up
  return path.resolve(here, "../../..");
}

export function readReleaseProvenance(
  rootDir = resolveMegrezInstallRoot(),
): MegrezReleaseProvenance | null {
  const manifestPath = path.join(rootDir, RELEASE_MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<MegrezReleaseProvenance>;
    if (!raw || typeof raw.commit !== "string" || !raw.commit.trim()) return null;
    const commit = raw.commit.trim();
    const shortCommit =
      typeof raw.shortCommit === "string" && raw.shortCommit.trim()
        ? raw.shortCommit.trim()
        : commit.slice(0, 7);
    return {
      schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : 1,
      repo: typeof raw.repo === "string" ? raw.repo : "unknown",
      commit,
      shortCommit,
      branch: typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : "unknown",
      dirty: Boolean(raw.dirty),
      builtAt: typeof raw.builtAt === "string" ? raw.builtAt : "",
      ...(typeof raw.deployedAt === "string" ? { deployedAt: raw.deployedAt } : {}),
      ...(typeof raw.deployedBy === "string" ? { deployedBy: raw.deployedBy } : {}),
      ...(typeof raw.hostId === "string" ? { hostId: raw.hostId } : {}),
      tasksBridgeContractVersion:
        typeof raw.tasksBridgeContractVersion === "number"
          ? raw.tasksBridgeContractVersion
          : TASKS_BRIDGE_CONTRACT_VERSION,
      ...(typeof raw.lockfileSha256 === "string" ? { lockfileSha256: raw.lockfileSha256 } : {}),
      ...(raw.artifactsSha256 && typeof raw.artifactsSha256 === "object"
        ? { artifactsSha256: raw.artifactsSha256 }
        : {}),
    };
  } catch {
    return null;
  }
}

export function formatReleaseBadge(release: MegrezReleaseProvenance | null): string {
  if (!release) {
    return `untracked (no ${RELEASE_MANIFEST_FILENAME}; tasks-bridge=v${TASKS_BRIDGE_CONTRACT_VERSION})`;
  }
  const dirtyTag = release.dirty ? ", dirty" : "";
  const hostTag = release.hostId ? ` · host=${release.hostId}` : "";
  const builtTag = release.builtAt ? ` · built=${release.builtAt}` : "";
  return `${release.shortCommit} (${release.branch}${dirtyTag})${hostTag}${builtTag} · tasks-bridge=v${release.tasksBridgeContractVersion}`;
}
