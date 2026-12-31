# AGENTS.md

Megrez 是基于 **Cordis 微内核** 与 **Mizar / Antigravity ACP 运行时**构建的**无 UI（Headless）**插件化 AI 基础设施，采用 DS-Bot 同款的**零 Session 永久上下文（Lifeline）**模型。本文件记录仓库的全局硬边界与验收规范。多主机发布、版本真相源与跨 Megrez+NSHerdr 协议上线规范见 [docs/deployment-and-release.md](docs/deployment-and-release.md)。

## 架构边界

- **纯 TypeScript 仓库，零修改 Mizar 内核**：仓库内不维护任何 Rust 源码，所有底层能力（LLM 路由、JSONL 会话持久化、Handoff 上下文交接、MCP 管理、Skills、Codemode、Trajectory）统一通过 `@mizar/sdk`（`v0.4.4`）拉起官方预编译 `mizar` 二进制并走 `mizar bridge`（协议 v2.0）NDJSON JSON-RPC 2.0 驱动。
- **Headless Cordis 微内核与原生 `@megrez/*` 插件架构**：
  - 彻底移除自研 Web UI、管理后台 HTTP 服务与 Koishi/ChatLuna 兼容包袱，聚焦 IM / CLI / 多主机 Agent 联邦宿主；
  - 核心能力拆分为平等的 Cordis `Service` 插件：`HttpService`（`ctx.http`，基于 `undici`）、`MizarService`（`ctx.mizar`）、`AgyService`（`ctx.agy`）、`LifelineService`（`ctx.lifeline`）、`MemoryService`（`ctx.megrezMemory`）、`TeamService`（`ctx.team`）、`HealthService`（`ctx.health`）、`FederationService`（`ctx.federation`）、`HerdrBridgeService`（`ctx.herdrBridge`）、`ScheduleService`（`ctx.schedules`）与 `MegrezAgentPlugin`；
  - `@megrez/core` 通过 `runtime.ts` 原生 ESM 导出 Cordis 核心符号及轻量 `ChannelRuntime`（`Bot`/`Adapter`/`Session`/`h`/`Element`/`Command`），全仓零 CJS 桥接；
  - 渠道与功能插件均以 `@megrez/channel-*`（`channel-snowluma`、`channel-telegram`）与 `@megrez/plugin-*`（`plugin-obscura`、`plugin-x`、`plugin-web-research`、`plugin-github`、`plugin-fish-tts`、`plugin-persona-state`）形态在仓库内统一维护。
- **DS-Bot 同款零 Session 永久上下文（Lifeline）**：
  - 对外不暴露会话列表与手动切会话：私聊按 `dm:<botId>` 跨渠道（CLI / QQ / Telegram 等）永久共享一条连续对话，群聊按 `group:<platform>:<channelId>:<botId>` 独立连续；
  - 底层 Mizar `sessionId` 由 `LifelineService` + `Context Steward` 无感管理（80% 压力自动判定原地 `compact` 或带交接笔记 `switch` 换段，支持 `/new-part` 干净开新段、SQLite FTS5 全文检索 `read_own_chat`、持久化排队与 `/steer` 插话）。
- **默认运行目录与凭据隔离**：默认运行目录为 `~/.megrez/`（可用 `MEGREZ_HOME` 改写），支持 `~/.megrez/megrez.yml`（含 `${{ env.VAR }}` 插值与 `~` 禁用前缀）并兼容旧 `~/.megrez/config.json`；Lifeline、分段记录与 FTS5 索引统一存储在 `~/.megrez/lifeline.sqlite`（自动迁移旧 `gateway-state.json`）；严禁将 Bot Token 等凭据写入仓库。

## 验证策略

**禁止编写任何测试代码**：不建 `tests/`、`__tests__/`、`*.test.*`、`*.spec.*`，不加任何测试框架，不在仓库中留存测试脚本。

- **静态门禁**：结构、类型与编译由 `tsc --noEmit` 与 `pnpm -r build` 兜底。
- **行为验收只写用户故事**（见 [docs/stories.md](docs/stories.md)）：交互渠道与运行时行为交给独立上下文的 Agent 或真实渠道（CLI / QQ / Telegram / Koishi 插件）按用户故事黑盒实跑验证。
- 新增核心能力或修完真坑时，只增补/更新对应用户故事（写清执行方、前置条件、操作步骤与可观测结果）。

## CI 与提交

提交前门禁（`tsc` 编译或类型检查报错即失败）：

```sh
pnpm -r build
pnpm -r typecheck
```

提交信息 `Verified:` 只列实际跑过的命令，不加 AI 署名。
