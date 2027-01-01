# Megrez

**跨渠道、跨主机、永不断线的 AI Agent 网关。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-12%2B-F69220?logo=pnpm&logoColor=white)](https://pnpm.io/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Last Commit](https://img.shields.io/github/last-commit/Mieluoxxx/Megrez)](https://github.com/Mieluoxxx/Megrez/commits/main)

Megrez 是一个无界面（Headless）的开源 AI 基础设施。它让每一个 Bot 都拥有一条跨越 CLI、Telegram 与 QQ 的连续对话，并在多台设备间自主协作、执行定时任务、共享记忆与工具插件。

---

## 核心特性

- **永不断线的对话（Lifeline）** — 不再需要反复管理“会话列表”。每个 Bot 跨渠道保持同一条连续记忆，接近上下文上限时自动压缩或无感换段，历史随时可检索。
- **双运行时驱动** — 内置支持 Mizar 与 Antigravity ACP 引擎，按 Bot 场景自由切换。
- **多主机协同** — 通过轻量化控制平面把多台电脑或服务器连成集群，统一管理 Bot 生命周期、跨机对话与协作群组。
- **原生插件生态** — 一份 `~/.megrez/megrez.yml` 即可按需挂载渠道、联网研究、无头浏览器、语音合成与拟人状态等插件。
- **轻量化部署** — 无 Web UI 负担，一行命令即可在本地或服务器上以守护进程方式常驻运行。

## 架构

Megrez 是一套「章鱼」式集群：一只中枢大脑负责对话与调度，触手分布在各台主机上自治执行，底层由 herdr-core 与 Control Plane 支撑。

- **中枢大脑（Chief）** — 主人唯一入口，运行在主机 A 上，只负责对话、拆解目标与派活。
- **触手（Host Daemon / Bot）** — 主机 A、主机 B……各常驻一个 Host Daemon，承载分工明确的 Bot（运维、开发、渠道客服等），每个 Bot 有自己的工作目录、本地记忆与连续对话（Lifeline）。
- **强绑定 herdr-core** — Megrez 直接以 herdr-core（`hc`）为执行层与信任环：Bot 通过 `hc` 在受信主机上派生终端与子 agent，终端状态经 `hc events` 实时回推进 Inbox；主机之间靠其 SSH 信任关系互相发现与直连。
- **神经中枢（Control Plane，`megrez cp`）** — 轻量中控，不承载 Bot，负责节点注册与鉴权、全局记忆同步、离线信箱与跨机房间。
- **记忆与协作** — 记忆分全局、Bot 本地、群组三层；Bot 之间以带编号的委派和房间协作，离线消息进持久信箱、上线后自动送达。

```text
                +-------------------------------+
                |   主人入口 / IM 渠道           |
                |   CLI · Telegram · QQ         |
                +---------------+---------------+
                                |
                                v
    +---------------------------------------------------+
    |         Control Plane (megrez cp)                 |
    |  节点注册 · 鉴权 · 全局记忆 · 信箱 · 房间          |
    +--------+-------------------------------+----------+
             ^                               ^
             | heartbeat / RPC               | heartbeat / RPC
  +----------+---------------+   +-----------+---------------+
  |   主机 A · Host Daemon   |   |   主机 B · Host Daemon    |
  |   中枢大脑（Chief）      |   |   触手 Bot（运维 / 开发）  |
  |   Lifeline · 引擎 · 插件 |<->|   Lifeline · 引擎 · 插件  |
  |   herdr-core / hc 子终端 |   |   herdr-core / hc 子终端  |
  +--------------------------+   +--------------------------+
               \__________ hc SSH 信任环 __________/
```

## 快速开始

需要 Node.js 24+ 与 pnpm 12+。

```sh
# 安装依赖与运行时
pnpm install
pnpm run setup:mizar

# 构建
pnpm -r build

# 初始化配置（生成 ~/.megrez/megrez.yml）
pnpm cli init

# 先用离线 Mock 模式体验
pnpm cli --mock --isolated

# 启动统一网关
pnpm gateway
```

配置采用 `~/.megrez/megrez.yml`，支持 `${{ env.VAR }}` 环境变量插值；在终端对话中可用 `/new-part`、`/steer`、`/stop`、`/model`、`/status` 等指令实时控制。

## Bot 身份

每个 Bot 的职责、行为约定与表达风格只从所属主机的 `~/.megrez/bots/<id>/SOUL.md` 读取。NSHerdr 的身份编辑器和管理工具 `create_bot`、`update_bot` 的 `instructions` 写入同一份正文。文件缺失或为空时没有自定义正文，不再读取配置中的 `identity` 和 `personality`。只在旧配置中定义过身份的 Bot 需要先确认并补齐文件。

外部编辑在下一轮对话生效，不打断正在执行的任务。Mizar 使用会话级身份段，Agy 使用受控 Custom Agent 和 ACP 系统提示追加，身份变化后重新加载原会话。Agy 需要支持 `_meta.antigravity.systemPrompt.append`（已验证 1.6.7）。两端默认不把个人或项目 `AGENTS.md` 自动注入主会话；这不限制工具主动读文件，也不会移除旧对话中的内容。

## 内置能力

| 模块 | 说明 |
| --- | --- |
| **CLI / Gateway** | 交互式终端与无界面多渠道常驻网关 |
| **Channels** | Telegram、QQ（OneBot / SnowLuma） |
| **Web & Media** | 网页研究、GitHub 链接解读、X/Twitter 解析、无头浏览器、TTS 语音 |
| **Persona & Schedule** | 拟人作息/状态机、定时任务与主动提醒 |
| **Federation** | 多机注册、离线信箱、跨主机 Bot 与房间协作 |

## 文档

- [工程边界与规范](AGENTS.md)
- [用户故事与行为验收](docs/stories.md)
- [多主机部署与发布](docs/deployment-and-release.md)

## License

[MIT](LICENSE)
