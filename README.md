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

- **永不断线的对话（Lifeline）** — 不再需要反复管理“会话列表”。已绑定的主人私聊可跨渠道延续，其他私聊与群聊分别保留上下文，接近上下文上限时自动压缩或无感换段，历史随时可检索。
- **双运行时驱动** — 内置支持 Mizar 与 Antigravity ACP 引擎，按 Bot 场景自由切换。
- **多主机协同** — 通过轻量化控制平面把多台电脑或服务器连成集群，统一管理 Bot 生命周期、跨机对话与协作群组。
- **原生插件生态** — 一份 `~/.megrez/megrez.yml` 即可按需挂载渠道、联网研究、无头浏览器、语音合成与拟人状态等插件。
- **轻量化部署** — 网关无需图形界面即可在本地或服务器上常驻运行。

## 架构

[架构宪法](docs/architecture/constitution.md) 规定每类数据由谁写入、消息如何交付，以及怎样证明旧路径已经退出。[清洗裁决表](docs/architecture/decisions.md) 按批次列出尚待验证的差异。下表是目标分工，不是发布状态。

| 组件 | 职责 |
| --- | --- |
| Control Plane | 管理集群成员、身份绑定、Chief 任命、联邦房间和全局记忆 |
| Host Daemon | 管理本机 Bot、会话、委托执行和收发记录 |
| Mizar / Agy | 通过引擎适配执行获准的回合，报告实际能力 |
| Cordis 插件 | 接入渠道和扩展能力，不自行决定授权或最终收件人 |
| NSHerdr / HC | 前者提供界面与工程看板，后者负责终端和进程 |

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

# 用模拟模型体验；这两个参数不负责隔离外部插件或网络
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
- [用户故事与行为验收](docs/stories.md)（历史故事与现行规范冲突时，以架构宪法为准）
- [多主机部署与发布](docs/deployment-and-release.md)

## License

[MIT](LICENSE)
