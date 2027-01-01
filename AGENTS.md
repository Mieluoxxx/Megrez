# AGENTS.md

## 架构变更必读

[架构宪法](docs/architecture/constitution.md) 是设计与验收依据；[裁决表](docs/architecture/decisions.md) 记录已知偏差。源码说明当前行为，不豁免历史设计。不得把目标架构描述成已经上线的能力。

- 修改前先明确条款、影响的裁决编号和唯一写入方；沿 CLI、插件、网关及控制面查到实际消费者。新问题追加编号，原编号不重排。
- 纯 TypeScript，不改 Mizar 内核。按功能组织目录；引擎 SDK 限于引擎适配，渠道协议限于渠道插件。处理真实差异，不新增万能网关或历史兼容层。
- 行为变更一起处理生产者、消费者、生成提示与验收故事。要证明新路径成立、旧路径不可达，不能只报编译结果。缺证保持待验。
- 不提交凭据、运行配置及用户数据。多主机发布另见[部署说明](docs/deployment-and-release.md)，不凭文档批准生产操作。

## 验证策略

**禁止编写任何测试代码**：不建 `tests/`、`__tests__/`、`*.test.*`、`*.spec.*`，不加任何测试框架，不在仓库中留存测试脚本。

- **静态门禁**：结构、类型与编译由 `tsc --noEmit` 与 `pnpm -r build` 兜底。
- **行为验收只写用户故事**（见 [docs/stories.md](docs/stories.md)）：交互渠道与运行时行为交给独立上下文的 Agent 或真实渠道（CLI / QQ / Telegram / 原生 Cordis 插件）按用户故事黑盒实跑验证。
- 新增核心能力或修完真坑时，只增补/更新对应用户故事（写清执行方、前置条件、操作步骤与可观测结果）。

## LayerFS

- 审计基线之后的隔离项目：`megrez/megrez-0aa2f97`（macos-host 的 SQLite Store `megrez`），来源为 Git `0aa2f97`，不与旧历史自动合并。
- 从已发布的 main 派生任务；setup 未发布时从 setup 派生。每个分支仅一个写入者，项目文件经 LayerFS 修改。
- host 挂载只做 Git 操作。本机工具读指定提交的独立导出；不在宿主挂载里构建。此文档任务不安装依赖，不提交 node_modules、dist 或构建缓存。
- 发布、升级、清理分支和压缩由维护者决定。

## CI 与提交

提交前门禁（`tsc` 编译或类型检查报错即失败）：

```sh
pnpm -r build
pnpm -r typecheck
```

提交信息 `Verified:` 只列实际跑过的命令，不加 AI 署名。
