# Megrez 用户故事验收清单

本仓库不编写单元测试、集成测试及测试脚本。所有行为回归通过真实环境下的用户故事验收：

- **运行与插件兼容类故事**：由独立上下文的 Agent 拉起官方预编译 `mizar` 二进制（`mizar bridge`）、`createMegrezApp`（Koishi v4 宿主）及真实 Koishi 插件（如 `../koishi-plugin-x`）进行黑盒验证。
- **渠道交互类故事**：在真实终端（`@megrez/cli`）或真实 IM 渠道（QQ OneBot / Telegram）中按真实用户操作流程验收。

每条故事只约束「前置条件 → 操作步骤 → 可观测结果」，不绑定内部私有实现细节。

---

## S1. Mizar Bridge 启停、协议校验与流式对话（Agent）

- **前置条件**：已通过 `pnpm run setup:mizar` 安装官方 `mizar` 二进制，或在 `--mock --isolated` 离线模式下运行。
- **操作步骤**：
  1. 通过 `createMegrezApp` 启动无 UI Koishi 宿主与 `MizarService`，等待启动就绪。
  2. 通过 `ctx.lifeline.sendTurn` 或 `pnpm cli --mock --isolated` 发起对话并观察流式输出。
  3. 分别验证正常 `app.stop()` 优雅退出（无 `EPIPE` 等未捕获异常）与底层 `mizar` 进程意外退出时的 `onUnexpectedExit` 快速失败。
- **可观测结果**：
  - `MizarService` 正常启动并在 `HealthService` 上报健康状态；CLI 实时流式输出回复且正常退出无报错。
  - 正常 `app.stop()` 不触发 `onUnexpectedExit` 且不会向已关闭管道写入 `unregisterTool` 导致 `EPIPE`；进程意外崩溃时 `apps/gateway` 非零退出交由进程守护重启。

## S2. 原生兼容 `../koishi-plugin-x` 与 `ChatLuna` 桥接（Agent）

- **前置条件**：工作区旁存在已构建的 `../koishi-plugin-x`，配置 `plugins["../koishi-plugin-x"]`（含 `whe_translate: true`、`model: "default"`、`detectXLinks: true`）并挂载 `puppeteer` 服务（或测试用 mock `puppeteer` 服务）。
- **操作步骤**：
  1. 启动 `createMegrezApp`（`chatlunaBridge: true`），观察插件加载与 `ready` 日志。
  2. 通过 Koishi `Bot` 分发 `/x` 指令，以及调用 `ctx.chatluna.createChatModel("default")` 进行一次翻译调用。
  3. 在群聊上下文中发送不包含 `@bot` 的普通消息。
- **可观测结果**：
  - `../koishi-plugin-x` 零告警、零报错成功加载，`x` 插件进入 Koishi registry，且 `ctx.chatluna` 在 `ready` 阶段立即可用并通过 Mizar 完成翻译调用。
  - `/x` 指令直接由 `koishi-plugin-x` 响应（`"您输入的url为空"`），不误唤醒 Megrez AI Agent；群聊无 `@bot` 的普通消息在默认 `mention` 策略下被 Megrez AI Agent 静默忽略。

## S3. DS-Bot 同款零 Session 永久上下文、跨渠道共享与 `/new-part` 换段（Agent）

- **前置条件**：在临时 `MEGREZ_HOME` 下启动 `createMegrezApp`（可离线 `--mock`），挂载多个 Koishi `Bot`（如 `onebot` 与 `telegram`）。
- **操作步骤**：
  1. 先从 `onebot` 私聊向 Chief 发送消息，再从 `telegram` 私聊向 Chief 发送消息。
  2. 发送 `/bot` 查看连续段号与上下文压力，再发送 `/new-part` 开启干净新段。
  3. 调用 `ctx.lifeline.chatIndex.search`（或 `read_own_chat` 工具）检索 Part 1 内容。
  4. 停止进程并以同一 `MEGREZ_HOME` 重启新实例，检查 `dm:chief` Lifeline 状态。
- **可观测结果**：
  - `onebot` 私聊与 `telegram` 私聊命中同一 `dm:chief` Lifeline 与同一个底层 Mizar `sessionId`。
  - `/new-part` 平滑滚动到 `Part 2`，将 `Part 1` 归档为 `segments[0]` 并同步进 SQLite FTS5，可通过关键词精准检回 `Part 1` 历史，且长期记忆保持完整。
  - 重启后的新实例直接恢复 `dm:chief` 的 `Part 2` 及原 `sessionId`。

## S4. Context Steward 自动压缩/换段（含压缩次数感知）、溢出自愈与锚点展开（Agent）

- **前置条件**：启用 `steward.enabled = true`，在长对话中触发上下文压力超过 `checkRatio`（或底层返回上下文溢出错误）。
- **操作步骤**：
  1. 持续对话直至达到压力阈值或触发溢出，观察 `LifelineService` 的自动处理及 `lifelines.compaction_count` 递增。
  2. 换段后检查 `segment-notes/` 交接笔记与新 Part 首条 `[Handoff · Part N]` 注入，并调用 `read_own_chat(action='note')` 与 `read_own_chat(action='around', part=1, seq=1)`。
- **可观测结果**：
  - 任务进行中时执行原地 `compact` 并递增 `compaction_count`（压缩次数越高 Steward 越倾向换段避免摘要失真）；话题结束或溢出时自动归档旧段、生成交接摘要并切入 `Part N+1`（重置 `compaction_count = 0`）。
  - `read_own_chat(action='around')` 可精准按 `[Part N #seq]` 锚点展开前后原始对话记录。

## S5. DS-Bot 四级作用域混合记忆（Layer 1 Markdown + Layer 2 SQLite）与权限治理（Agent）

- **前置条件**：配置 Main Bot `chief`、专员 Bot `assistant` 与私密 Bot `diary`（`private: true`），启动包含 `MemoryService` 与 `TeamService` 的 `createMegrezApp`。
- **操作步骤**：
  1. 校验四级权限矩阵：Main Bot 写 `team`、私聊写 `user`、带 `target_bot` 读写非私密专员 `assistant`、访问私密 Bot `diary`；专员写 `team` 或跨 Bot 查改；群聊读写 `user`；私聊读写 `room`。
  2. 通过 `remember` 写入 `user:owner`、`bot:chief`（`pin: true`）、带中文关键词的 `topic` 记忆以及过期 TTL 记忆，尝试写入 `sk-...` 密钥；调用 `replace_memory` 原地修订并调用 `move_memory` 将条目从 `bot:chief` 升格到 `team`。
  3. 分别在专员私聊与群聊调用 `renderFrozenSnapshot`、`consumeDeltaNotice` 与 `buildAutoRecallNotice`；在终端运行 `pnpm cli memory team`、`pnpm cli memory user`、`pnpm cli memory journal` 与 `pnpm cli memory all`。
- **可观测结果**：
  - 仅 Main Bot 可写 `team` 及跨 Bot 读写非私密专员；Private Bot 硬隔离（连 Main Bot 不可访问且不共享 `user`）；群聊严格屏蔽 `user` 个人隐私记忆（冻结快照、增量 delta、BM25 召回与 `/memory` 均不泄露）。
  - `replace_memory` 与 `move_memory` 均记录到 `journal.jsonl` 并实时同步 Layer 2 `memory-index.sqlite`；段内新增记忆经 `<memory_delta>` 增量送达且不破坏段初冻结 `<memory>` 前缀缓存；中文双字词 BM25 召回 `topic` 且自动过滤过期 TTL。
  - CLI `/memory team|user|room|journal|all|<bot>` 均以对齐表格清晰展示各层记忆与变更审计日志。

## S6. 多 Bot 团队委派、阻塞追问（`ask_back`）与零唤醒备注（Agent）

- **前置条件**：配置主 Bot `chief` 与至少一个专职 Bot，启动包含 `TeamService` 的 `createMegrezApp`。
- **操作步骤**：
  1. 由当前 CP 任命的 Chief 在获授权回合调用 `create_bot`、`list_bots`、`delegate_work` 派活，验证未获任命的 Bot 无法调用 `create_bot` / `stop_bot`。
  2. 专职 Bot 在委派回合中调用 `ask_back` 触发 `yieldTurn`，由调用方用 `answer_work(work_id, attempt_id, answer)` 恢复；调用 `note_bot` 留下静默备注。
- **可观测结果**：
  - 委派任务在 SQLite `coordination.sqlite` 追踪，完工后自动回报调用方；`ask_back` 立即让出回合直到被回复；`note_bot` 不唤醒目标 Bot，仅在其下次自然唤醒回合前静默注入上下文。

### S6.1 跨主机委派与回传（裁决 026、027、030、032、035、038、043、044）

- **前置条件**：两个网关使用独立目录和机器身份，均已在同一个控制平面登记。两边都有 chief 和 saki，B 的主机名为 verify-b。先让 B 离线。
- **操作步骤与可观测结果**：
  1. A 执行 `megrez works delegate --from chief --to saki@verify-b --goal '列出缺少的材料' --json`。保存返回的工作号和尝试号。用 `megrez works show <工作号> --json` 查看，邮箱暂存不表示 B 已接单，A 的同名专员不执行。未知主机、私有目标、普通消息夹带派单均不能创建工作。
  2. B 上线后只在该工作专用会话执行一次。若专员追问，在 A 执行 `megrez works answer <工作号> --from chief --attempt <尝试号> --answer '只查公开资料' --json`。工作号不变、尝试号递增；旧答复和错误发起者均被拒绝。受托专员不能再派单。
  3. A 离线时让 B 完工；A 恢复后能查到原工作结果。重投相同派单或结果不重复执行或汇报。执行中重启不能重新开工，必须能查到中断状态。未指定房间的 CLI 来源只查账本，不唤醒私聊。
  4. B 再次离线时派另一单，在 A 执行 `megrez works cancel <工作号> --from chief --attempt <尝试号> --json`。确认前不得显示已取消；B 先收到取消时，迟到的派单不启动。取消不影响其他工作。
  5. 联邦房间只加入 chief@verify-a。给第 1 步的命令加 `--room <房间号>`，再用同一房间发送另一条消息。等待期间原房间仍可对话；A 离线时让 B 完工，恢复 A 后原房间只有一条对应的工作回报。相同回执重放不新增消息，不属于该房间的 saki 不能指定该房间派单，派单后被移除的成员也不能再向该房间汇报。
  6. 从真实外部群聊用 `delegate_work` 指定同一远端专员并要求回原群。结果只回原群一次，不进入其他群或私聊。群发送失败不得改变工作结算，也不能显示已送达。

## S7. QQ OneBot v11 与 Telegram 原生 Koishi 渠道及流式输出（真实 IM）

- **前置条件**：配置 `~/.megrez/megrez.yml`（或环境变量）中的 `channels.qq`（SnowLuma / NapCat）与/或 `channels.telegram`，运行 `pnpm gateway`（或 `pnpm qq` / `pnpm telegram`）。
- **操作步骤**：
  1. 在 QQ 群和 Telegram 群分别发送普通发言、带 `@bot` 的文本/图片消息，以及触发 `koishi-plugin-x` 推文解析（含图片/合并转发）。
  2. 在私聊发送长回复请求并测试 `/steer`、`/stop`、`/model`、`/status`。
- **可观测结果**：
  - Telegram 私聊/群聊支持 `typing` 状态与节流编辑流式输出，QQ 支持分段去 Markdown 与 Satori 图文/视频/`<figure>` 合并转发。
  - `/status` 输出零噪音健康摘要；默认 `mention` 策略下群聊普通发言不误触发 AI。

## S8. YAML 配置脚手架、`${{ env.VAR }}` 插值与 CLI 管道/交互运行（Agent / 终端）

- **前置条件**：在干净的 `MEGREZ_HOME` 下执行。
- **操作步骤**：
  1. 运行 `pnpm cli init` 生成 `~/.megrez/megrez.yml`。
  2. 通过管道向 `pnpm cli --mock --isolated` 顺序输入 `/status`、`/bot`、`hello`、`/exit`。
- **可观测结果**：
  - `init` 生成带 `koishi-plugin-x` 与 `${{ env.VAR }}` 示例的 `megrez.yml`。
  - CLI 顺序执行每一行命令与流式对话回复，最终优雅退出（退出码 `0`）。

## S9. 本地 Unix Socket 控制面、一键守护进程启停与离线查询（Agent / 终端）

- **前置条件**：在干净的临时 `MEGREZ_HOME` 下执行 `pnpm cli init`（无需配置任何外部 IM 渠道）。
- **操作步骤**：
  1. 网关未启动时，依次运行 `pnpm cli status`、`pnpm cli bots`、`pnpm cli works`。
  2. 运行 `pnpm cli start -d --mock --isolated` 在后台拉起无头网关，再运行 `pnpm cli status`、`pnpm cli bots`。
  3. 运行 `pnpm cli chat chief` 发送对话并退出，运行 `pnpm cli new-part chief` 与 `pnpm cli bots`。
  4. 通过 `create_bot`（或写入 `coordination.sqlite` 的 `team_bots`）新增动态 Bot，运行 `pnpm cli shutdown` 停止网关，再检查离线 `pnpm cli bots` 及重新 `pnpm cli start -d` 后的在线 `pnpm cli bots`，最后再次 `pnpm cli shutdown`。
- **可观测结果**：
  - 网关未启动时 `status`、`bots`、`works` 均离线降级读取 `megrez.yml`、`lifeline.sqlite` 与 `coordination.sqlite`（退出码 `0`，状态显示 `offline` / `stopped`），不报错退出。
  - `pnpm cli start -d` 即使在零外部 IM 渠道配置下也能正常后台启动（日志写入 `$MEGREZ_HOME/logs/gateway.log`），并监听 `$MEGREZ_HOME/control.sock`（权限 `0600`）。
  - `chat` 自动附着到运行中的后台网关实时流式吐字；`new-part` 后在线与离线 `bots` 均准确展示 `P2 (1 arch)`；动态创建的 Bot 持久化在 `coordination.sqlite` 的 `team_bots` 表中，重启后不丢失。
  - `pnpm cli shutdown` 优雅停止后台网关并自动清理 `control.sock`。

## S10. QQ 群语义意图识别（引用收尾过滤、粘滞追问与防骚扰误判）（真实 IM / Agent）

- **前置条件**：启用 `snowluma`、`persona-state`（`wakeup` + `inputGuard: decision`、`harassmentEscalation`）且 `gemini-decision-1` 可达。
- **操作步骤**：
  1. 在 QQ 群内先由 Owner 触发 Bot 回复，再由群友引用 Bot 回复分别发送纯收尾/笑声（如 `嗯嗯哈哈哈`、`收到`、`草`）与实质追问/接梗（如 `这些卖点我这都有`、`那你查过官方仓库吗？`）。
  2. 在群内发送第三人称提及（如 `我刚给小助手把粘滞窗口改成10秒了`）与 10 秒粘滞窗口内的追问/批评（`3.x`、`这句话就不好`）及元调参旁白（`得调`）。
  3. 群友引用文章吐槽第三方代码/软件（含“压根不懂”“垃圾”等情绪词），或在群内发送正常闲聊/轻度玩笑/Bot 问题反馈（如 `这个CQ码怎么露出来了`、`你要@她再说`）；对照组发送恶意刷屏/辱骂 Bot 的发言。
- **可观测结果**：
  - 引用 Bot 发送纯收尾/笑声/表情时走 `Wakeup(quote) -> IGNORE`，静默不回话且不提前排空 `<group_context>`；实质追问/接梗走 `Wakeup(quote) -> WAKE` 并正确区分当前发言人与旁白说话人。
  - 第三人称提及与元调参旁白（`得调`）判定 `IGNORE`，短窗口内实质追问或主管当场批评（`这句话就不好`）判定 `WAKE`。
  - 针对第三方技术/文章的直白吐槽判为 `intent=legitimate`，普通群聊玩笑与 bug 反馈判为 `intent=casual_chat` / `legitimate` 且均保持 `stage=0`（不误记骚扰）；针对 Bot 本人的刷屏捣乱/恶意辱骂（`teasing_spam` / `malicious_abuse`）才正常升级 `stage=1/2/3`。

## S11. 群聊 GitHub 链接自动识别与精简人设简介（`koishi-plugin-github`）（真实 IM / Agent）

- **前置条件**：在 `~/.megrez/megrez.yml` 的 `plugins` 中启用 `github`（或 `koishi-plugin-github`），配置 `assistant`（小助手）与 `snowluma` / `persona-state`。
- **操作步骤**：
  1. 群友在 QQ 群发送一条裸 GitHub 仓库链接（如 `https://github.com/Mieluoxxx/Mizar` 或带 `/tree/...`、`/blob/...` 子路径，不 `@小助手`）；间隔小于 `channelCooldownSec`（或同仓库小于 `repoCooldownSec`）再次发送。
  2. 群友发送 GitHub 非仓库页链接（如 `/issues/1`）或私有/404 仓库链接。
  3. 群友直接 `@小助手 详细分析一下 https://github.com/Mieluoxxx/Mizar`。
- **可观测结果**：
  - 首次公开仓库链接静默在后台抓取仓库元信息与清洗后的 README 摘要，不向群里打印 README 原文也不发额外卡片，而是通过 `megrezContextPrefix` + `megrezBypassMention` 唤醒小助手直接发出一小段自然人设简介。
  - 冷却窗口内重复裸链接或同一仓库链接静默跳过，不刷屏；非仓库子路径（如 `/issues/`）及私有/404 仓库在未点名时不触发报错打扰。
  - 点名 `@小助手` 提问时不受群冷却拦截，直接将预抓仓库上下文喂给小助手加速作答。

## S12. Bot 全局统一模型与思考强度（跨私聊 / 多 QQ 群一致）（真实 IM / CLI）

- **前置条件**：配置多个 QQ 群（默认 Bot 为同一 Bot，如 `assistant`）与管理员私聊/CLI；`lifeline.sqlite` 启动前存在历史 `group:qq:*:<botId>` 遗留行时也可自动清理。
- **操作步骤**：
  1. 在 QQ 群 A 中由 Owner 发送 `/model <新模型>` 与 `/effort <level>`；再在 QQ 群 B、Owner 私聊以及 CLI（`pnpm cli model --bot assistant`、`pnpm cli effort --bot assistant`）分别查询 `/model`、`/effort`、`/bot` 与实际对话。
  2. 通过 CLI 或 QQ 群 B 发送 `/model reset` 与 `/effort reset`，再到 QQ 群 A 与私聊确认状态。
- **可观测结果**：
  - 同一 Bot 在所有 QQ 群、非 Owner 私聊、Owner 私聊与 CLI 始终共享唯一的模型与思考强度（底层统一映射到 `dm:<botId>`）；任一渠道切换或重置立即对全部群与私聊生效，不会出现各群各自独立模型的分裂现象。
  - 启动时 `LifelineStore` 自动清理历史非 `dm:<botId>` 的 `lifeline_models` 遗留记录，不再遮蔽 Bot 全局模型。

## S13. 定时任务插件 `koishi-plugin-cron` 调度与 QQ 群 Bot 主动发言（真实 IM / Agent）

- **前置条件**：在 `~/.megrez/megrez.yml` 的 `plugins.cron` 中配置 `timezone: Asia/Shanghai` 与一条群定时任务（`cron: "30 10 * * *"`、`once: true`、`mode: agent`、`bot: saki`、`platform: qq`、`channelId: "100000001"`），启动 `megrez.service` 且 SnowLuma QQ 适配器在线。
- **操作步骤**：
  1. 启动后通过 Owner 私聊或 `/cron`、`/cron.runs` 查看任务状态与下一次触发时间；校验 `/status` 健康面板中 `cron` 插件状态。
  2. 到达 `10:30`（或由 Owner 执行 `/cron.run <id>` 手动验证）时，观察目标 QQ 群消息与 `cron.sqlite` 的 `cron_runs`、`cron_jobs` 记录，并在同一分钟内重启一次网关确认不重复触发。
- **可观测结果**：
  - `CronService` 按时区匹配到 `10:30` 后通过 `ctx.lifeline.sendTurn` 唤醒 `assistant`（写入 `group:qq:100000001:saki` 生命线上下文），并以自然人设口吻向 QQ 群 `100000001` 发送询问，无定时任务或系统术语泄露。
  - `cron_runs` 原子占位去重确保同一分钟内即使重启也不会重复发消息；`once: true` 任务在成功后自动标记 `completed_at`，次日不会重复刷屏。

## S14. 24h 打工人精力曲线、凌晨睡眠静默与精力-烦躁耦合机制（真实 IM / Agent）

- **前置条件**：启用 `snowluma` 与 `persona-state`（配置 `bots: ["saki"]`、`circadian`、`energy`、`harassmentEscalation`），`megrez.service` 运行中。
- **操作步骤**：
  1. 在不同作息节点（如 `10:30` 上午工作、`12:30` 午睡低谷、`15:00` 下午高精力、`19:00` 刚下班很累、`23:45` 深夜临睡滑坡）与凌晨睡眠期（`00:30–06:30`）由 Owner 触发 `/persona` 查看精力基准与烦躁倍率，并分别由 Owner 与普通群友在群里点名小助手。
  2. 在高精力时段（`15:00`）与低精力时段（`19:00` 或 `23:45`）由非 Owner 群友发送同等轻度逗弄消息，观察 `Harassment` 日志中的 `mul` 倍率与 Stage 升级；触发 Stage 2 通牒后再次逗弄进入 Stage 3 静默，等待 20 分钟冷却结束与跨过 `06:30` 睡眠周期后分别观察表现。
- **可观测结果**：
  - `00:30–06:30` 睡眠期时，非 Owner 群友消息被零 token 静默跳过（不消耗决策/对话模型调用），Owner 消息依然正常唤醒小助手并呈现清醒度极低、克制微抱怨的回复；工作日与节假日沿用统一作息曲线。
  - 每次成功回复后在回合完成回调中按实际回复长度、是否应对骚扰与恶劣天气累加短期疲劳债，闲置后按分钟衰减并贴合当下时段基准曲线。
  - 高精力时段烦躁升温倍率 `0.8x`、消气更快；低精力时段放大至 `1.35x` / `1.65x`。Stage 2 仅发一次现代口语冰冷通牒（无古风翻译腔），再犯直入 Stage 3 静默 20 分钟；当天冷却到期保留余怒底分（`1.0`），跨过 `00:30–06:30` 睡眠周期后彻底清零翻篇。

## S15. Mizar v0.4.2 Bridge 2.0、回合恢复、统一信箱与事件流接入（CLI / Agent）

- **前置条件**：`@mizar/sdk` `v0.4.2`（`protocolVersion: "2.0"`）已安装，`megrez.service` 运行中；对话曾经历 `/compact`、Handoff 封存分段或中断回合。
- **操作步骤**：
  1. 启动后确认 `LifelineService` 通过 `setHandoffConfig` 下发 `supersedeReads`、`dropUseless` 等裁剪参数（通过 `pnpm cli status` 验证 `protocol=2.0` 健康状态）。
  2. 在 `pnpm cli chat assistant` 中执行 `/compact` 或长轮工具调用，触发 Mizar `handoff.*`、`job.*`、`agent.retry`、`agent.turn_notice`、`agent.steer_applied` 生命周期事件；在生成中途用 `/steer <内容>` 插话，观察确认回执与 `steer applied` 事件。
  3. 当回合因中断/`truncated`/`max_steps` 结束并提示 `canResume` 时，执行 `/resume`（或 `POST /resume`）无缝继续生成，不重复追加用户消息。
  4. 确认 `minimal` 思考档已被移除，`/effort` 与 `VALID_REASONING_EFFORTS` 仅接受 `off|low|medium|high|xhigh|max`。
- **可观测结果**：
  - `CliTurnRenderer` 与控制面（`control.ts`）实时展示 `Context handoff (...)`、`handoff sealed`（含 token 前后对比）、后台 Bash `bg job` 起止、`retry` 退避重试、`turn_notice` 与 `steer applied` 提示。
  - `LifelineService` 提供 `resumeTurn` / `canResume`、`followup`、`removeInboxMessage` 与带 `messageId` 的 `steer`；控制面同步提供 `POST /resume` 与 `POST /followup`。
  - `read_own_chat` 支持无锁只读列出并读取 Mizar `segments` 与结构化 `digest`（修改文件、执行命令），不泄露本地 `!!` 审计命令输出。

## S16. 团队通知、追问和分阶段取消（CLI / 多 Bot）

- **前置条件**：隔离网关和具备工具能力的两名非私人 Bot；治理操作需要当前 CP 授权。普通委派与收件人私聊使用不同会话。
- **操作步骤**：
  1. 向空闲 Bot 依次发送 silent、steer、wake。另在忙碌时发一次 steer，并在隔离链路中重放确认丢失的情况。
  2. 让两个任务都向同一 Bot 派发，在其中一件中追问。以工作号和尝试号答复，重复上一尝试的答复和取消，再取消当前尝试。观察原群、其他账号、线程以及私聊。
  3. 接收方处理中断时核对取消状态。对明确退出和结果未知的两种情形分别重查；另对指定 Bot 执行紧急停止，检查其他 Bot 的会话。
- **可观测结果**：
  - silent 只存备注；空闲、无能力或明确拒绝的 steer 不写备注也不唤醒。确认未知不再投递。wake 在明确未执行时才能启动下一轮。
  - 工作使用 `work:<工作号>`，问答保持在该工作。过期答复、错尝试、同名新 UUID 不得接管。追问和结果的交付分别记账，回到原账号原线程，未知不得补发。
  - `cancel_work(work_id, attempt_id, reason?)` 先锁定尝试，未确认时为 cancelling。只有确认未启动或真实退出才是 cancelled。取消 B 不能停止 A 或清空用户私聊。紧急停止和清队是不同操作。

## S16a. 后台唤醒不抢跑下一条消息（Agent / CLI）

- **前置条件**：隔离网关、独立工作目录与会话，Mizar 0.4.4。分别验证引擎先就绪和默认启动；每轮只注册一份事件订阅。
- **操作步骤**：首轮开始回复后发送第二条，在首轮结束前插话并取消首轮，保留队列。观察插话推迟事件，在收尾期间用 followup 唤醒。分别让前台收尾先结束、后台先结束，以及两个后台回合连续执行。
- **可观测结果**：收尾或后台仍占用时第二条保持排队；最后一方释放后第二条只启动一次，正常完成，队列归零，无 session is already running。没有观察到推迟和自主唤醒事件不能算通过。

## S16b. 持久队列、恢复和未知确认（网关 / CLI）

- **前置条件**：使用全新临时 HOME、运行目录和工作区，禁用真实渠道。确认私有 socket、进程和目录归属；保留每条输入的唯一标识。
- **操作步骤**：同一会话同时提交至少三条消息，在第一条执行期间只读查询 pending_queue，记录 rowid 和状态。分别观察正常排空、清队与提升交错、领取后中断再用同一目录重启。用另一个 Bot 检查会话隔离。
- **可观测结果**：正常队列按持久接收顺序处理，收尾前不得并行启动。清队仅确认成功移除的项，提升期间以实际确认结算。重启后仅恢复仍可证明身份与权限的待领项，越权或换代的项为 failed；中断的执行中项或丢失确认的插话为 unknown，不能自动重放。每条均须在历史、回执或剩余记录中可对账。
- **正常停机对照**：在私有控制接口同时发多条聊天和普通消息，确认队列形成后请求 shutdown。尚在等待的流必须得到明确结束或结果未确认；普通 RPC 未确认时返回 HTTP 503 和 result_unknown，不得断开成空响应。核对首轮的收尾记录，重新启动后比对每个编号，不能遗漏首轮、重复发送或自动重用失效的主人身份。

## S17. 自治主机 Herdr 直连桥接、`herdr-core` 信任发现与跨机群组协同

- **前置条件**：多台主机（如 `host-a`、`host-b`、`worker-2`）各自运行独立的 Megrez 守护进程，并通过 `herdr-core`（`hc`）建立 SSH 机器信任关系。
- **操作步骤**：
  1. 启动 Megrez 网关，确认 `HerdrBridgeService` 在 `:7878` 监听并生成 `0600` 的 `~/.megrez/api-token`，`FederationService` 自动将本机 `megrez.host` 文档写入本机 `herdr-core`。
  2. 客户端或本机执行 `auth.hello({ token, bot_id, include_snapshot: true })` 直连本机 `127.0.0.1:7878`，确认即使远端主机离线，本机 Bot 依然毫秒级在线并流式回复。
  3. 调用 `federation.discover`，确认自动通过 `hc` `machine.list` + `doc.get("megrez.host")` + `file.read(".megrez/api-token")` 发现所有受信任主机上的自治 Bot（`bot@host`）。
  4. 调用 `room.create({ name, members: ["chief@host-b", "ops@worker-2", "net-ops@host-a"] })` 创建跨机群组，发送消息或 `@某Bot`，确认目标主机上的自治 Bot 在各自机器上独立执行并把回复实时写回群聊。
- **可观测结果**：
  - 本机与远端客户端通过统一 TCP NDJSON JSON-RPC 2.0 协议主动直连各自目标主机的 Megrez，零中心单点代理。
  - 无直连 LAN 的远端主机自动回退 `hc exec --on <host>` 访问对方 `control.sock` `/federation/rpc` 完成跨机群消息投递。
  - 群组记录与消息持久保存在锚点主机 `~/.megrez/federation.sqlite` 中，支持实时推送 `room.message` 与成员状态更新。

## S17a. 同一 Herdr 连接在私聊与隔离任务间切换（JSON-RPC 客户端）

- **前置条件**：客户端用 `auth.hello` 绑定 Bot `sample`，全程复用这一条连接。
- **操作步骤**：
  1. 从 `dm:sample` 开始，两次用 `session.new({ isolated: true })` 新建不同的任务 T1、T2，每次都用 `session.subscribe({ session_id: "dm:sample" })` 切回私聊，形成私聊 → T1 → 私聊 → T2 → 私聊。
  2. 每次切换后用 `turn.submit` 发送不同标记，交替显式传入当前键和省略键。回复期间追加两条排队消息，分别执行 `queue.remove`、`queue.steer`，再用 `turn.cancel` 取消当前回合。
  3. 在任务仍回复时切回私聊，查看快照和心跳，发送并取消私聊消息，再订阅原任务核对历史与队列。
- **可观测结果**：快照的 `session.id`、历史、活跃回合和队列属于所选会话；流式事件、队列更新与心跳的 `session_id` 与其一致。切回私聊后不再收到旧任务的流式事件，私聊的发送、队列操作和取消均不影响任务。

## S17b. Herdr 私聊与独立任务的活动回合快照（客户端 / Agent）

- **前置条件**：同一 Bot 有私聊和两个独立任务 A、B。各会话先完成不同数量的回合，方便区分回合编号。
- **操作步骤**：
  1. 仅在私聊生成正文时，用新连接首次 `session.subscribe` 订阅空闲的 A；再让 A 单独运行，分别重连私聊、A 和 B。
  2. 让三个会话并发执行，使用不同的内容标记和工具参数。在推理、正文流式输出、工具运行期间，分别用独立连接重新订阅每个会话，对照原连接的事件流。
  3. 依次结束或取消回合，每次重新订阅三个会话，直到全部空闲。尝试订阅另一 Bot 的任务键。
- **可观测结果**：快照的 `session.id` 与订阅目标一致。空闲时 `state=idle` 且 `active_turn=null`；运行时回合编号、步骤、正文、推理和运行中的工具只对应本会话的事件。结束一个会话不会清空其他会话的回合。跨 Bot 的任务键被拒绝。

## S17c. Steer 生效后显示用户消息（Herdr 客户端）

- **前置条件**：两个客户端订阅同一 Mizar Bot 的私聊，另一个客户端订阅该 Bot 的独立任务。
- **操作步骤**：
  1. 在私聊发起多步任务，生成期间将一条带唯一标记的普通文本排队，点击 Steer，等它在当前回合生效。
  2. 再让另一 Bot 用 `note_bot(mode="steer")` 插话。回合结束后正常发送下一条私聊消息。
- **可观测结果**：队列清空后，两个私聊客户端均无需刷新即可看到一次该用户文本（`event.committed`，`kind: "user"`），不带渠道前缀。代理插话仅显示为通知，独立任务不收到私聊事件。下一条用户消息和回复正常显示。

## S18. agy 多次工具调用后的上下文用量（CLI / Agent）

- **前置条件**：使用加载了新构建的网关和一个 agy Bot，能观察 ACP 用量通知。
- **操作步骤**：连续对话三轮，第二轮执行两次只读工具调用。记录每轮最后的 `usage_update.used`，在回合结束后通过 `auth.hello`（`include_snapshot: true`）读取 `snapshot.context`，并查看 `megrez bots` 的 CTX。
- **可观测结果**：`used_tokens` 与本轮最后的 `used` 一致，不会在回合结束时跳到工具调用的累计 `totalTokens`。没有 `used` 时按本轮输入与输出之和估算；仅有累计值时保留上次读数。`max_tokens` 与窗口大小一致，CTX 与快照一致。

## S19. agy 会话记忆快照、游标绑定与群聊隔离（Agent）

- **前置条件**：存在 `team` 全局记忆、`bot` 局部记忆与 `room` 群聊记忆（且 `memory_deltas` 中已有历史增删记录），配置至少一个 `engine: "agy"` Bot。
- **操作步骤**：
  1. 向一个全新 agy lifeline（如新私聊或新 Task）发起首轮对话，检查 `session/new` 传入的 `systemPrompt`、首轮 `notices` 及 `memory-index.sqlite` 中的 `memory_session_cursors` 记录。
  2. 在同一会话中途新增一条可见主记忆后发起第二轮对话，验证是否收到新增 `<memory_delta>`；再触发 `/new-part`（`startNewPart`）或模拟 `session not found` 自动重建，检查新会话的 `systemPrompt` 与首轮 `notices`。
  3. 以群聊/联邦房间 lifeline（如 `group:qq:<gid>:<bot>` 或 `room:fed:<rid>:<bot>`）分别触发首次建会话、换段与自动重建。
- **可观测结果**：
  - 新建 agy 会话首轮不再灌入历史 `<memory_delta>`，`memory_session_cursors` 仅以真实 `sessionId` 落库（不产生 `lifelineKey` 孤儿游标）；已加载会话的后续轮次正常收到段内新增 `<memory_delta>`。
  - agy 会话 rollover（`startNewPart`）及 `session not found` 自动重建后，新会话 `systemPrompt` 仍包含完整冻结 `<memory>` 快照与 topic 列表，且旧会话游标被清理、新会话首轮不灌入历史 delta。
  - 群聊/联邦房间 agy 会话首建、换段与重建均严格排除 `team`/`user` 隐私记忆并正确加载对应 `room` 群聊记忆。

## S19a. 离线发信与恢复收件（跨机 CLI）

- **前置条件**：客户端与测试 Worker 已接入同一隔离控制面。先确认目标 Bot 在线，记录初始会话条数。
- **操作步骤**：正常停止测试 Worker，等 Fleet 确认目标离线。仅执行一次 `megrez bot send <bot@host> "<唯一标记>" --json`，再启动同一 Worker，并等待至少两个心跳。恢复后另发一条在线消息作对照。
- **可观测结果**：离线发送使用控制面 `POST /v1/mailbox/send`，返回 `queued: true` 与目标主机、Bot 均匹配的记录。重连后同一记录从 pending 变成 acked，远端历史中标记只出现一次。在线发送直接返回结果，不新增邮箱项。仅排队不能证明送达。

## S20. 主机心跳超时与恢复时的 Fleet 订阅（Agent / 终端）

- **前置条件**：在本机启动隔离控制面，设置 `hostOnlineTtlMs=100`，同时保持 TCP `fleet.subscribe` 和 SSE `/v1/fleet/events` 连接。
- **操作步骤**：
  1. 上报一个 `working` Bot，活动数为 1、排队数为 2，附带一个活动会话。在 TTL 内续报相同心跳。
  2. 停止心跳 240 ms，查询 `/v1/fleet`，继续等待至少一个 TTL，再恢复相同心跳。
- **可观测结果**：两条连接均依次收到 `working → offline → working` 的 `bot.status`。续报不触发变化，持续离线只推送一次；离线时两项计数均为 0、活动会话为空，与快照一致。恢复后计数和会话与上报值一致。


