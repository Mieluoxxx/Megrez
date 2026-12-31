# Megrez

基于 **Cordis 微内核** 与 **Mizar / Antigravity ACP 双运行时**构建的**无 UI（Headless）**插件化 AI 基础设施与多主机 Bot 集群平台：

1. **零 Session 永久上下文（DS-Bot 同款 Lifeline）**：每个 Bot 对外只有一条永不断线的连续对话（私聊 `dm:<botId>` 跨 CLI / QQ / Telegram 互通；群聊独立连续）。Context Steward 在上下文接近上限时自动决定原地压缩或写交接摘要无感换段，历史分段永久存入 SQLite FTS5，随时可用 `read_own_chat()` 检索；空闲时可 `/new-part` 开干净新段而不丢记忆。
2. **原生 Cordis 插件架构（零 Koishi 依赖）**：底层直接运行原生 ESM `cordis` `Context` 与轻量 `ChannelRuntime` / `CommandRegistry` / `HttpService`（基于 `undici`），一份 `~/.megrez/megrez.yml` 即可按短名（如 `snowluma`、`obscura`、`x`、`web-research`）挂载全部 `@megrez/*` 插件。
3. **极简 Headless 工作区结构**：
   - `packages/core`（`@megrez/core`）：Cordis 核心运行时与服务集合（`MizarService`、`AgyService`、`LifelineService`、`MemoryService`、`TeamService`、`HealthService`、`FederationService`、`HerdrBridgeService`、`ScheduleService`、`HttpService`、`ChannelRuntime`、`MegrezAgentPlugin`、`createMegrezApp`、插件加载器）。
   - `packages/channel-snowluma`（`@megrez/channel-snowluma`）：基于官方 `@snowluma/sdk` 的 QQ（SnowLuma）渠道适配器、群聊增强与 QQ 工具集。
   - `packages/channel-telegram`（`@megrez/channel-telegram`）：Telegram（grammY）渠道适配器，支持图文/视频及流式节流编辑 `TurnSink`。
   - `packages/plugin-obscura`（`@megrez/plugin-obscura`）：由纯 Rust 无头浏览器 Obscura 驱动的 CDP 浏览器服务（`ctx.puppeteer`）。
   - `packages/plugin-x`（`@megrez/plugin-x`）：Twitter/X 推文解析、Obscura 截图、Mizar 兜底翻译与 Bot 点评插件。
   - `packages/plugin-web-research`（`@megrez/plugin-web-research`）：只读 GitHub API、SSRF 安全网页抓取与 Exa/DeepWiki MCP 桥接。
   - `packages/plugin-github`（`@megrez/plugin-github`）：聊天消息 GitHub 链接自动识别与仓库摘要预注入。
   - `packages/plugin-fish-tts`（`@megrez/plugin-fish-tts`）：Fish Audio 语音合成与智能语音/文字路由。
   - `packages/plugin-persona-state`（`@megrez/plugin-persona-state`）：拟人作息、日历、天气、精力与防骚扰状态机。
   - `packages/plugins`（`@megrez/plugins`）：可选示例插件（`museSamplePlugin`，默认关闭）。
   - `apps/gateway`（`@megrez/gateway`）：统一无 UI 多渠道与插件网关入口。
   - `apps/cli`（`@megrez/cli`）：交互式流式终端入口与 `init` 配置脚手架。

仓库工程边界见 [AGENTS.md](AGENTS.md)，行为验收见用户故事清单 [docs/stories.md](docs/stories.md)，多主机协同发布与跨仓协议上线规范见 [docs/deployment-and-release.md](docs/deployment-and-release.md)。

## 构建与运行

```sh
# 1. 安装依赖并下载校验官方 mizar 二进制（v0.4.4）
pnpm install
pnpm run setup:mizar
pnpm exec mizar-sdk path

# 2. 构建并类型检查 TypeScript 工作区
pnpm -r build
pnpm -r typecheck

# 3. 生成默认配置文件 ~/.megrez/megrez.yml
pnpm cli init

# 4. 离线 Mock 模式启动交互式 CLI
pnpm cli --mock --isolated

# 5. 启动无 UI 统一网关（挂载已配置的 QQ / Telegram / Koishi 插件）
pnpm gateway

# 仅启动单渠道：
TELEGRAM_BOT_TOKEN="123456:your-token" pnpm telegram
```

## 配置与原生 Megrez 插件

默认配置文件为 `~/.megrez/megrez.yml`（支持 `${{ env.VAR }}` 环境变量插值、`~` 禁用前缀，并自动兼容旧 `~/.megrez/config.json`）：

```yaml
workspace: ~/.megrez/workspace
toolsMode: coding

steward:
  enabled: true
  checkRatio: 0.8

agent:
  groupPolicy: mention
  owners: ["your-admin-user-id"]

bots:
  - id: chief
    name: Chief
    role: Chief of Staff

channels:
  telegram:
    token: ${{ env.TELEGRAM_BOT_TOKEN }}

# 原生加载 Megrez/Cordis 插件（短名自动解析 @megrez/plugin-* / @megrez/channel-*）
plugins:
  snowluma:
    url: ws://127.0.0.1:3001
    token: ${{ env.QQ_ONEBOT_TOKEN }}
  obscura: {}
  x:
    cookies: ${{ env.X_AUTH_TOKEN }}
    whe_translate: true
    model: default
    detectXLinks: true
    useForward: false
```

## 常用斜杠命令

- `/bot`：查看当前 Bot、Lifeline 连续段号（`Part N`）、上下文压力与团队状态
- `/model [序号|模型名|reset]`：查看或热切换当前 Lifeline 的模型
- `/new-part`（别名 `/new`）：空闲时开启干净新段（保留长期记忆与可搜旧段历史）
- `/steer <内容>`：向正在生成的回合中途插话
- `/stop`（别名 `/cancel`）：立即中断当前生成
- `/compact [焦点]`：手动触发原地检查点压缩
- `/status`：零噪音 `HealthBoard` 健康状态面板
- `/tools`、`/mcp`、`/plugins`：查看工具、MCP 与已加载的 Koishi/Megrez 插件

## 编写原生 Megrez + Cordis 插件

```ts
import type { Context } from "cordis";
import "@megrez/core";

export const name = "my-megrez-plugin";
export const inject = ["mizar"];

export async function apply(ctx: Context) {
  await ctx.mizar.registerTool(
    {
      name: "hello_megrez",
      description: "Say hello from a Megrez plugin",
      parameters: { type: "object", properties: { name: { type: "string" } } },
      async execute(args, tctx) {
        return { text: `Hello ${args.name ?? "world"} (lifeline=${tctx.lifelineKey})` };
      },
    },
    ctx,
  );
}
```
