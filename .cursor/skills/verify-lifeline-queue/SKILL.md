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

默认以三条消息检查 11 条不变量。`--inv` 的快速配置只含两条消息，不替代三条消息的恢复顺序检查。遇到首条反例会停止，非零退出需查原因。要分别复核时运行：

```bash
for inv in NoSilentDrop AtMostOnceExecution NoExecuteAfterCancel AtMostOneOutcome NoTurnOverlap NoStartWhileNativeBusy SubscriptionReady NoStartWhileReserved QueueHasOwner; do
  if "$D/check.sh" --inv "$inv"; then echo "$inv: PASS"; else echo "$inv: exit=$?"; fi
done
```

每份结果均用 pstack **/statechart** 解读。通过时查迁移图，失败时检查每条最短路径和跳过的规则。只关注第一条失败会遗漏另一种时序。`--spec` 可指定临时 TLA 模型，`--cfg` 可指定完整配置；`--inv` 单独检查时使用固定两条消息的配置。源码摘要不一致会先退出 2，表示需复核映射，不能算作 TLC 反例。

## 同步版本与覆盖

- **Sync commit:** LayerFS `125672c94963f833b7baa24ab9c94c2a3bd8c8069ee922b8c20894fe4c25e52517`，对应 14 个实现文件见 [coverage.txt](coverage.txt)，内容摘要见 [coverage.sha256](coverage.sha256)。模型的通过不代表引擎或渠道已完成实测。
- 上一同步点 `128325831ab86d59edccad352ee73c3027e5840617abfd296234c702a2993aecd5`。本次覆盖清单只变更 control.ts 的 Work 查询和命令入口。GET /works 只读；POST /works 读取请求体后复核停机状态，停止接单时返回 503；房间参数只指定回报地址。命令经 TeamService 派单或答复，执行时仍由 sendTurn 等待恢复、检查停机、入队或占用前台。取消按尝试经 cancelDelegatedAttempt，不是 StopTurnClearQueue。入口没有直接写队列、占用或引擎订阅，GracefulRestart 的停机顺序未变。邮箱、跨主机确认、尝试级取消与原群交付不属于这个单键模型。
- 以下相对路径均在 packages/core/src/。一条 JS 栈内无 await、无重入时按原子动作处理。当前仅模型化一个键；不同调用方被视为向同一键提交的环境输入。

| 动作 | 对照实现 |
|---|---|
| SendTurn、EnterTurn | lifeline.ts 的 sendTurn 先等 recoveryReady。之后同步选择 enqueueTurn 或 executeTurn。第一次异步操作前先持久入队或设置前台占用；herdr/turns.ts 仅在明确提交时创建回合。 |
| StartPromote、EngineAcceptSteer、EngineRejectSteer、LoseSteerAck、FinishPromote | runPromoteQueuedToSteer 在线核验完成后重查队列、回合和授权，同一同步段 claimPending 并标记 promoting。Mizar 与 Agy 适配器区分明确拒绝与未知；仅拒绝可释放，清队时则结算取消。已接收或未接收都可能丢失确认；markPendingUnknown 把该项移出调度。 |
| Persist、Restart | chat-index.ts 按 rowid 记录提交顺序；journal 仅表示已排队且仍未结算的项，含已领取项。lifeline.ts 在恢复前标记 running 为 unknown，校验 UUID、引擎和身份，拒绝项可查但不调度；lifeline-store.ts 将中断的工作尝试隔离。Restart 合并中断、重新订阅、核验和首次调度；直接执行而未入队的回合中断不保证恢复。 |
| GracefulRestart | app.ts 的 stopApp 先通知 lifeline.ts 禁止收件与继续出队，等待已启动执行、插话与观察者结算，再释放引擎和存储。正常收尾的前台项不再重放；超时未能结算的持久行按 Restart 处理。control.ts 与 control/chat.ts 给未确认的调用者明确终止响应。模型把收尾和恢复合并为一条边，不对传输时限或进程退出时间作承诺。 |
| RemoveQueued、StopTurnClearQueue | 单条删除和 removePendingBatch 必须先确认持久删除才向调用者报告取消。清队保留正在提升项，记录 cancelPromoting；对已确认接受或已失去确认的项，不把取消当作成功。 |
| TurnFinishEnterFinally、TurnFinishAfterObservers | executeTurn 的 finally：进入异步观察者等待，等全部 onTurnEnd 结束后才释放并触发 drain。herdr-bridge.ts 的 onTurnEnd 有 getContextPressure 等待窗口。 |
| DeferNative、NativeWake | lifeline/turn.ts 的 beginTurn 绑定上下文。agent/mizar-engine.ts 通过 agent/engine.ts 的事件接口连接 agent/mizar-events.ts。inbox_deferred 暂存消息与去掉用户、委派和定时任务标识的上下文；runId=null 的 turn_start 以 sessionId 占用对应会话。 |
| NativeReserve、NativeSleep | agent/mizar-events.ts 用 pending、awake、reserved 分开已暂存、在执行和已预留。holdsTurn 包含后两种，不把普通作业或暂存误认作原生占用。最后释放时 finishNativeTurn 只删除匹配的 nativeLifelines 条目，不触碰前台。 |
| BindEngine、engineReady、subscribed | app.ts 可先后注册服务。lifeline.ts 在 start 里用 Cordis inject 绑定订阅，跟随作用域销毁。模型区分引擎已就绪、晚就绪两种初态，晚就绪时将服务注入和同步订阅归入同一步。仅建模引擎已可接收请求后的发送。 |
| DrainNext | 只在无前台、后台和提升占用时，按队首同步校验、领取并进入 executeTurn。drainTasks 合并重入唤醒，drainWakes 防止收尾期间丢唤醒。模型将同次唤醒内的有序领取合并为原子动作。 |

## 性质、证据与判定

三条消息配置保留原九条安全不变量，并增加 DurableOrder 与 NoBlindRetry。当前模型穷举 10,073 个不同状态，深度 17。状态数是诊断线索，不是通过标准。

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
| DurableOrder | 队列顺序与持久顺序一致，已领取运行的队列项不能越过尚未领取的前项。 | 通过 |
| NoBlindRetry | 失去确认或恢复时发现已领取的项不能再回到待执行队列。 | 通过 |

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

单个 lifelineKey，三条各提交一次的消息。覆盖两种订阅时序、后台预留与连续唤醒、观察者收尾、删除与提升、确认丢失、进程中断后仅恢复可授权的待领项。仅表示 SQLite 成功提交后的顺序和状态，不模拟数据库内部、传输细节、多键、监听器同步重入、审批策略、外部系统副作用、引擎内部重试或公平性。重启时仅处理本地记录，不代表对端已退出。

源码变更后先核对上表动作与写入点，尤其是 activeLifelines、nativeLifelines、pendingQueues、cancelPromoting、drainWakes、events.wake/sleep。LayerFS 使用 commit diff 对比上一同步点。先在隔离分支复核行为和反例，再按 coverage.txt 中的文件顺序更新摘要并运行 check.sh。禁止用更新摘要代替语义核对。

恢复负例：将两条存活队列项交换再领取，应触发 DurableOrder；将未知确认按明确拒绝重新放回队列，应触发 NoBlindRetry。负例仅在隔离分支的临时模型运行。

负例维护：在临时模型分别恢复 NativeSleep 清掉前台、前台释放忽略 NativeHeld、BindEngine 漏订阅、NativeHeld 忽略 reserved，应能分别触发 NoTurnOverlap、NoStartWhileNativeBusy、NoStartWhileNativeBusy 和 NoStartWhileReserved。临时移除入队 push、忽略 drain 的 promoting 保护、清队时连正在提升的条目一起取消，源码摘要应先分别报漂移。在副本对应改动模型，用 `--spec` 和 `--inv` 复核，分别应触发 NoSilentDrop、AtMostOnceExecution、AtMostOneOutcome 与 NoExecuteAfterCancel。不要直接改正式检出。
