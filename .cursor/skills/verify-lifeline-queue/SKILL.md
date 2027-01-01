---
name: verify-lifeline-queue
description: 用 TLA+ / TLC 检查 Megrez 单会话排队、插话提升、清队、Mizar 自主唤醒、观察者收尾与下一轮互斥。修改 LifelineService、subscribeMizar、引擎注册时机或异步 onTurnEnd 时使用。
---

# Lifeline 消息队列与回合互斥

## 先运行

在 Megrez 根目录运行。沿用 Java 21、TLC 2.19（tla2tools v1.7.4）。默认读 `~/.cache/mizar-formal/tla2tools-v1.7.4.jar`，优先 Homebrew openjdk@21；可用 JAVA_BIN、TLA_JAR 提供绝对路径。脚本隔离每次运行的 Java 临时目录和状态文件；若标准库解析失败，先排查并发解压、Java 与 jar 文件，不要当作产品反例。

```bash
D=.cursor/skills/verify-lifeline-queue
"$D/check.sh"
```

默认同时检查 9 条不变量。遇到首条反例会停止，非零退出需查原因。要分别复核时运行：

```bash
for inv in NoSilentDrop AtMostOnceExecution NoExecuteAfterCancel AtMostOneOutcome NoTurnOverlap NoStartWhileNativeBusy SubscriptionReady NoStartWhileReserved QueueHasOwner; do
  if "$D/check.sh" --inv "$inv"; then echo "$inv: PASS"; else echo "$inv: exit=$?"; fi
done
```

每份结果均用 pstack **/statechart** 解读。通过时查迁移图，失败时检查每条最短路径和跳过的规则。只关注第一条失败会遗漏另一种时序。`--spec` 可指定临时 TLA 模型，`--cfg` 可指定完整配置；`--inv` 单独检查时使用固定两条消息的配置。源码摘要不一致会先退出 2，表示需复核映射，不能算作 TLC 反例。

## 同步版本与覆盖

- **Sync commit:** `80e2fd425702eecbef33cb530d4b01fef656486e`（main）及前后台分离后的本地工作树；精确文件由 [coverage.sha256](coverage.sha256) 记录，路径见 [coverage.txt](coverage.txt)。同步表示源码与模型已核对，不代表无缺陷。
- 旧同步点 `d359263` 在 backup/pre-oss-rewrite，验证技能首版为 `ace517c`。公开主线从 `0fdb9ce` 导入，`80e2fd4` 仅更新 README。两条历史没有共同祖先，核对时用提交树之间的直接 diff，不能只看当前分支祖先。本次将前台回合和引擎后台回合分开记账，未改变收件箱目标校验或 Herdr 的 MCP 管理。
- 以下相对路径均在 packages/core/src/。一条 JS 栈内无 await、无重入时按原子动作处理。当前仅模型化一个键；不同调用方被视为向同一键提交的环境输入。

| 动作 | 对照实现 |
|---|---|
| SendTurn、EnterTurn | lifeline.ts 的 sendTurn、enqueueTurn、executeTurn。已忙或已有队列则排队，否则在第一个 await 前设置 activeLifelines。非原生 followup 可归约成同样的忙时入队。 |
| StartPromote、EngineAcceptSteer、EngineRejectSteer、FinishPromote | queueSummary、promoteQueuedToSteer、steer、settleQueued。先标记 promoting，跨 await 等待结果；结算时只在引擎拒绝并已标记取消时清掉该条。 |
| RemoveQueued、StopTurnClearQueue | removeQueued 不允许删除正在提升的消息；stopTurn 的同步部分保留它并记录 cancelPromoting，然后才异步取消引擎。 |
| TurnFinishEnterFinally、TurnFinishAfterObservers | executeTurn 的 finally：进入异步观察者等待，等全部 onTurnEnd 结束后才释放并触发 drain。herdr-bridge.ts 的 onTurnEnd 有 getContextPressure 等待窗口。 |
| DeferNative、NativeWake | lifeline/turn.ts 的 beginTurn 绑定上下文。agent/mizar-engine.ts 通过 agent/engine.ts 的事件接口连接 agent/mizar-events.ts。inbox_deferred 暂存消息与去掉用户、委派和定时任务标识的上下文；runId=null 的 turn_start 以 sessionId 占用对应会话。 |
| NativeReserve、NativeSleep | next_turn 入箱、领取和撤回按 ID 记录。用户触发下一轮或正常结束时仍有未领消息则保留后台占用，允许 reserved → awake 重复。最后一轮结束或预留取消，finishNativeTurn 只释放匹配的 nativeLifelines 记录，不改前台 activeLifelines。暂停保留收件箱不等于正有后台回合。 |
| BindEngine、engineReady、subscribed | app.ts 可先后注册服务。lifeline.ts 在 start 里用 Cordis inject 绑定订阅，跟随作用域销毁。模型区分引擎已就绪、晚就绪两种初态，晚就绪时将服务注入和同步订阅归入同一步。仅建模引擎已可接收请求后的发送。 |
| DrainNext | drainPendingQueue 在前后台均空闲且没有 promoting 时出队，同一同步片段立即进入 executeTurn。它不是等下一次模型调度才尝试。两条提交的边界内，已从队列启动第二条时没有第三条等待被循环取出。 |

## 性质、证据与判定

两条消息的默认配置穷举 257 个不同状态。旧版 457 个状态包含漏订阅和提前释放导致的错误路径，不能按状态数判断覆盖高低。

| 性质 | 承诺与失效影响 | 结果 |
|---|---|---|
| NoSilentDrop | 标为排队的消息和内存队列双向一致，否则用户以为仍在等待。 | 通过 |
| AtMostOnceExecution | 同一条消息不会既成功插话又重复执行。 | 通过 |
| NoExecuteAfterCancel | 已报告取消的队列消息不能再执行。 | 通过 |
| AtMostOneOutcome | 一条排队消息不能同时收到已取消和已插话。 | 通过 |
| NoTurnOverlap | 上一轮观察者尚未收尾时不能启动下一轮，否则旧清理会与新执行交错。 | 通过 |
| NoStartWhileNativeBusy | 后台 Mizar 正占用会话时不能从前台启动另一轮，否则出队后引擎会拒绝。 | 通过 |
| SubscriptionReady | 引擎服务晚就绪也必须安装事件订阅。 | 通过 |
| NoStartWhileReserved | 两次后台回合之间已有下一轮预留时，不能插入前台回合。 | 通过 |
| QueueHasOwner | 有待发消息时至少有前台、后台或正在提升的条目持有队列。 | 通过 |

保留原有六条性质。NoSilentDrop 只检查排队期间的成员关系，不保证出队后引擎能成功执行。QueueHasOwner 是安全性约束，不代表最终一定能运行。

### 修复前的两条六步反例

共同前缀：第一条执行 → 第二条排队 → 另一次插话留到下一轮 → 第一条进入观察者收尾 → 原生后台回合启动。第二条排队与插话推迟的先后可互换。

1. **已订阅，后台先结束**：NativeSleep 清掉同一个 activeLifelines 并同步 drain，第二条在第一条 onTurnEnd 返回前启动。对应 NoTurnOverlap。
2. **前台先结束**：TurnFinishAfterObservers 删除 busy 并 drain，未等后台结束。未订阅时后台回合对宿主不可见；已订阅时重复 add 同一 Set 键也不代表两个持有者。对应 NoStartWhileNativeBusy。

公开主线首次可定位到 `0fdb9ce`。旧历史 `dbee499` 引入原生收件箱结束路径，`1f89dca` 已同时存在异步观察者，`ae303c3` 拆出事件订阅及启动时 available 检查。`d359263` 修了前台提前释放，未改变 sleep 的独立释放路径。不要归因于这次收件箱目标校验。

### 实际回放方法

只用临时 HOME、MEGREZ_HOME、独立 sessionsDir 和工作区，Node 24、Mizar SDK/二进制 0.4.4、协议 2.0、mock 模型、toolsMode=none、无外部渠道和控制端口。通过 registerTurnObserver 记录 onTurnStart、onTurnEnd 进入和离开的相对时间；再记录 SDK 的 agent.inbox_deferred、agent.turn_start/end、runId 是否为空以及第二条的错误。

- 先以 createMegrezApp 启动并确认订阅情况；另一次用 Cordis 在 mizar 服务已注入后挂载 LifelineService，使用真实 TeamService。不要改写忙碌集合或手工发 SDK 事件。
- 首条出现文本后 sendTurn 第二条，等待 steer 接受另一条插话，再 stopTurn(clearQueue=false) 取消第一轮但保留收件箱。必须看到 inbox_deferred；第一轮 onTurnEnd 中发 followup 让暂停的原生收件箱继续。没有延迟事件或 runId=null 就不能声称复现。
- 修复前：已订阅、收尾延长 900 ms 时第二条在 241 ms 启动，收尾在 926 ms 结束；默认启动漏订阅、收尾 40 ms 时第二条在 96 ms 启动，后台第一轮在 270 ms 结束。两次第二条都报 session is already running。
- 修复后：两种启动方式各应只有一份订阅。分别观察后台先结束、前台先结束；两个连续后台回合之间不能出队。以第二条 completed、队列归零、无重复启动为准，不只看进程退出码。事件回调按注册顺序同步执行，最后一次 turn_end 的业务监听器可能先于记录日志的监听器启动下一条。

## 边界和维护

单个 lifelineKey、两条各提交一次的消息。原生分支从前台执行中的延迟插话开始，覆盖前台进入 finally 后的唤醒、预留、连续唤醒与结束。未领取消息抽象为是否预留下一轮，不模拟具体 ID 和 SDK 传输。保留清队、删除和提升竞争，观察者合并成一次可暂停的等待。忽略多键、引擎崩溃与重连、SQLite 镜像、监听器同步重入、引擎内部重试、compact、resumeTurn、startNewPart、权限和附件能否插话。只检查安全性和死锁，不承诺公平调度或时限。

用 `git diff 80e2fd4 -- $(<.cursor/skills/verify-lifeline-queue/coverage.txt)`（Bash）和 git status 检查工作树。另搜 activeLifelines、nativeLifelines、pendingQueues、cancelPromoting、drainingLifelines、events.wake/sleep 的全部写入口，不能只看摘要。SHA-256 仅提示漂移，不代替语义核对。源码变了先按 /maintain-formal-verification-skill 对齐动作和 coverage.txt；在隔离副本用新摘要验证，核对后才前移同步版本和摘要：`xargs shasum -a 256 < "$D/coverage.txt" > "$D/coverage.sha256"`。模型不能因红灯而删掉自主分支。修复后按反例重放，再在临时副本恢复错误动作，确认能再次报警。

负例维护：在临时模型分别恢复 NativeSleep 清掉前台、前台释放忽略 NativeHeld、BindEngine 漏订阅、NativeHeld 忽略 reserved，应能分别触发 NoTurnOverlap、NoStartWhileNativeBusy、NoStartWhileNativeBusy 和 NoStartWhileReserved。临时移除入队 push、忽略 drain 的 promoting 保护、清队时连正在提升的条目一起取消，源码摘要应先分别报漂移。在副本对应改动模型，用 `--spec` 和 `--inv` 复核，分别应触发 NoSilentDrop、AtMostOnceExecution、AtMostOneOutcome 与 NoExecuteAfterCancel。不要直接改正式检出。
