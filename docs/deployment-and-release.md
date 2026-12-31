# Megrez 版本真相源、多主机协同发布与跨仓库协议上线规范

本文档定义 Megrez 的唯一源码真相源（SSOT）、各主机运行目录同步边界、幂等部署与校验流程，以及跨 **Megrez + NSHerdr** 协议变更时的发布顺序与检查门禁。

---

## 1. 唯一真相源（SSOT）与目录边界

- **唯一 Git 真相源**：`https://github.com/Mieluoxxx/Megrez`（主分支 `main`）。
- **主开发检出目录（`host-a`）**：`~/workspace/mine/Plough/Megrez`（任务隔离开发通过 LayerFS `megrez/megrez` 分支进行，合并回 `main` 后再统一发布）。
- **线上运行目录只作为部署目标，严禁直接编辑源码或 `dist/`**：

| 主机 | 角色 | 运行目录 | 服务托管方式 | 节点保留路径（禁止删除/纳入版本控制） |
| --- | --- | --- | --- | --- |
| `host-a` | Worker（含 NSHerdr Tasks Bridge） | `~/.local/share/megrez` | `launchd`: `com.megrez.gateway` | `~/.megrez/`、`node_modules/` |
| `host-b` | Worker | `~/.local/share/megrez` | `launchd`: `com.megrez.gateway` | `~/.megrez/`、`node_modules/` |
| `worker-1` | Worker（含 QQ/Telegram/Obscura/X 插件） | `/home/user/workspace/Megrez` | `systemd --user`: `megrez.service` | `~/.megrez/`、`node_modules/` |
| `worker-2` | Worker | `/root/.local/share/megrez` | `systemd --user`: `megrez-gateway.service` | `/root/.megrez/`、`node_modules/` |
| `worker-3` | Worker | `/home/user/.local/share/megrez` | `systemd --user`: `megrez.service` | `~/.megrez/`、`node_modules/` |
| `cp-node` | Control Plane（可选） | `/opt/megrez` | `systemd`: `megrez-control-plane.service` | `/root/.megrez/`、`node_modules/` |

主机清单以仓库内 [`deploy/fleet-hosts.json`](../deploy/fleet-hosts.json) 为准。

### 运行时版本溯源（`.megrez-release.json`）

每次通过 `deploy/deploy-fleet.sh` 发布时，都会在目标运行目录写入 `.megrez-release.json`（已被 `.gitignore` 忽略，永不提交到 Git），记录：

- `repo` / `commit` / `shortCommit` / `branch` / `dirty`
- `builtAt` / `deployedAt` / `deployedBy` / `hostId`
- `tasksBridgeContractVersion`（与 NSHerdr host 对齐的契约版本号）
- `lockfileSha256`（用于检测依赖变化）
- `artifactsSha256`（核心构建产物 SHA-256 摘要，用于捕获运行目录里的孤立热改）

运行中的网关通过 `GET /status` 暴露该信息，`megrez status` 会直接打印当前运行的 commit 与协议版本。

---

## 2. 统一、幂等的多主机发布与校验流程

发布工具：[`deploy/deploy-fleet.sh`](../deploy/deploy-fleet.sh)（底层 [`deploy/deploy-fleet.mjs`](../deploy/deploy-fleet.mjs)），采用**纯 Node.js + Allowlist Tarball over SSH**，不依赖远端存在 `git`/`rsync`/`pnpm`（原生兼容无 `git`/`rsync`/`pnpm` 的 `worker-3` 与 `cp-node`）。

### 常用命令

```sh
# 1. 预演发布计划（只读，不修改任何主机）
./deploy/deploy-fleet.sh --dry-run

# 2. 发布全部 5 台 Worker 主机（host-a, host-b, worker-1, worker-2, worker-3）
#    默认执行：干净 Git 校验 -> 凭据泄露扫描 -> pnpm build & typecheck -> 核心单测 -> 逐台同步、重启、哈希校验
./deploy/deploy-fleet.sh

# 3. 仅发布指定主机，或连同 cp-node Control Plane 一起发布
./deploy/deploy-fleet.sh --only mbp,tuf
./deploy/deploy-fleet.sh --include-cp

# 4. 全网只读漂移与健康审计（检查 .megrez-release.json、dist SHA-256、服务状态、koishi-plugin-x 完整性）
./deploy/deploy-fleet.sh --verify
pnpm run deploy:verify

# 5. 检查本机 Megrez tasks-bridge <-> NSHerdr host 协议兼容性
./deploy/deploy-fleet.sh --check-protocol
pnpm run deploy:check-protocol
```

### 安全与幂等保障机制

1. **禁止脏树发布**：默认拒绝在存在未提交改动的仓库中发布（仅调试/应急可显式传 `--allow-dirty`，并会在 `.megrez-release.json` 中标记 `dirty: true`）。
2. **凭据防泄露门禁**：`.gitignore` 与发布脚本双层拦截 `.env`、`megrez.yml`、`control-plane.json`、`*.pem`/`*.key`、`sk_owner_*`/`sk_machine_*` 等敏感文件与值，严禁进入 Git 或发布包。
3. **白名单清理 + 节点特有内容保护**：同步前仅清理白名单内的一方 `<pkg>/dist` 与 `skills/megrez`，绝不触碰 `node_modules/`、`.git/`、`~/.megrez/`；对声明在 `preservedPaths` 的路径在解压前后分别校验 SHA-256，若被意外修改或删除立即中止报错。
4. **不破坏既有服务配置**：重启严格复用主机现有的 `launchd` plist（`launchctl kickstart -k`）与 `systemd` unit（`systemctl [--user] restart`），不覆写自定义 Node 路径或环境变量。
5. **依赖漂移提示**：解压前比对 `pnpm-lock.yaml` 哈希；若输出 `LOCKFILE_DRIFT=1`：
   - 有 `pnpm` 的节点（`host-a` / `worker-1` / `worker-2`）：在对应运行目录执行 `pnpm install --frozen-lockfile --prod`。
   - 无 `pnpm` 的节点（`host-b` / `worker-3` / `cp-node`）：在同平台构建好依赖后单独同步 `node_modules`，再重启服务。

### 回滚流程

```sh
git -C ~/workspace/mine/Plough/Megrez checkout <last-known-good-commit>
./deploy/deploy-fleet.sh --only <affected-hosts>
./deploy/deploy-fleet.sh --verify
```

---

## 3. 首次基线收口清单（一次性对齐 `worker-1` 与各节点）

当包含最新线上改动与本发布工具的 `main` 合并后，按以下顺序完成一次性基线收口：

1. **推送唯一真相源**：在 `host-a` 的 `~/workspace/mine/Plough/Megrez` 确认工作区干净后 `git push origin main`。
2. **无损对齐 `tuf:/home/user/workspace/Megrez`**：
   ```sh
   ssh tuf '
     set -eu
     cd ~/workspace/Megrez
     # 1. 备份当前状态（保留历史痕迹，不动 packages/koishi-plugin-x）
     git branch -f backup/pre-ssot-reconcile HEAD
     git stash push -u -m "pre-ssot-reconcile" -- . ":(exclude)packages/koishi-plugin-x" || true
     # 2. 对齐 origin/main（.gitignore 已忽略 packages/koishi-plugin-x/）
     git fetch origin
     git reset --hard origin/main
     # 3. 验证 koishi-plugin-x 完好
     test -f packages/koishi-plugin-x/package.json
     git status -sb
   '
   ```
3. **执行首次全网发布与验证**：
   ```sh
   cd ~/workspace/mine/Plough/Megrez
   ./deploy/deploy-fleet.sh --dry-run
   ./deploy/deploy-fleet.sh
   ./deploy/deploy-fleet.sh --verify
   ./deploy/deploy-fleet.sh --check-protocol
   megrez fleet
   ```

---

## 4. 跨 Megrez + NSHerdr 协议变更发布顺序与检查方式

当改动同时涉及 Megrez（如 `packages/core/src/tasks-bridge.ts`）与 NSHerdr Host（如 `host/src/tasks/`，典型案例如 #27 `backlog -> todo + start`）时，**严禁**两边无序独立上线，必须遵守以下顺序：

### 模式 A：可兼容演进（Expand -> Migrate -> Contract，优先采用）

1. **先扩服务端（NSHerdr Host）**：NSHerdr Host 先上线，兼容接收旧格式与新格式字段/状态。
2. **更新契约与客户端（Megrez）**：同步更新 `packages/core/src/tasks-bridge.ts`、递增 `TASKS_BRIDGE_CONTRACT_VERSION`（`packages/core/src/release.ts`）并更新 `deploy/deploy-fleet.mjs` 的 `checkNsherdrProtocol()` 断言。
3. **先放行 `host-a`（唯一连接 `nsherdr.sock` 的主节点）**：
   ```sh
   ./deploy/deploy-fleet.sh --check-protocol
   ./deploy/deploy-fleet.sh --only mbp
   ./deploy/deploy-fleet.sh --verify --only mbp
   ```
4. **验收 `host-a` 端到端任务链路**：确认 `megrez status` 显示新 commit 与契约版本，调用只读 `task_list` / 实测目标操作正常。
5. **铺开其余节点**：`./deploy/deploy-fleet.sh --only host-b,worker-1,worker-2,worker-3 && ./deploy/deploy-fleet.sh --verify`。
6. **最后收缩服务端（Contract）**：待全网节点均升级至新契约版本后，再在 NSHerdr Host 移除旧字段兼容代码。

### 模式 B：破坏性协议变更（如直接移除旧状态 `backlog`）

1. **确认静默窗口**：确保当前无 Chief 正在执行 `task_create` / `task_update` 回合。
2. **先上线 NSHerdr Host（Server）**并确认 `~/.config/nsherdr/nsherdr.sock` 恢复监听。
3. **紧接着立即发布 Megrez `host-a`（Client）**：`./deploy/deploy-fleet.sh --only mbp`。
4. **立刻执行协议门禁与验证**：
   ```sh
   ./deploy/deploy-fleet.sh --check-protocol
   ./deploy/deploy-fleet.sh --verify --only mbp
   ```
   若 `--check-protocol` 失败，立即按第 2 节回滚 `host-a`（或回滚 NSHerdr Host），禁止继续向其他主机扩散。
5. **确认 `host-a` 通过后再同步其余 Worker 主机**：`./deploy/deploy-fleet.sh --only host-b,worker-1,worker-2,worker-3 && ./deploy/deploy-fleet.sh --verify`。

### 每次跨仓协议发布的必查项

- [ ] `packages/core/src/release.ts` 中 `TASKS_BRIDGE_CONTRACT_VERSION` 与 `TASKS_BRIDGE_CONTRACT` 已同步更新。
- [ ] `packages/core/test/tasks-bridge.test.mjs` 与 `packages/core/test/release-and-deploy.test.mjs` 全部通过。
- [ ] `./deploy/deploy-fleet.sh --check-protocol` 返回 `PASS`（确认 Megrez 契约与本机 `nsherdr.sock` 实际响应一致且无已废弃状态残留）。
- [ ] `./deploy/deploy-fleet.sh --verify` 在全部目标主机返回 `OK`（无 commit 漂移、无 `dist` 孤立修改、服务均 `active`、`worker-1` 的 `koishi-plugin-x` 完整）。
