# AgentLoop 取舍

本文记录 AgentLoop 的设计取舍和当前 Driver 的实现。[决定](adr/0004-one-agent-loop-driver.md)

四家循环是同一个骨架上的策略差别，不各写一套。驱动保持一份 `SessionManager`、`Tools` 和 `Llm`。循环是挂在 Instance Scope 里的一个 Effect：收件箱有工作就走一步，流式请求，把结果写入日志，再决定继续或停止。插件卸载时，这一轮的工具 fiber 随 Scope 收掉。

对照来源：本地 DSH 的 `ReactLoopAgent`；Pi `packages/agent/src/agent-loop.ts`（`badlogic/pi-mono` `0aadb223`）；OpenCode `v2.0.11` `ab60f08c69` 的 `packages/core/src/session/runner/`；Codex `main` 的 `codex-rs/core/src/session/turn.rs`（2026-12-04 读取）。

## 相同的骨架

先收下输入，请求模型，有工具调用就执行并把结果送回。没有工具调用，且没有更优先的输入时停下。Turn 是用户这一轮，step 是其中一次模型请求。中途插话和「模型还要调工具」是两件事。

DSH 和 OpenCode 最接近：都从日志重建下一步，都区分步边界和轮边界。Pi 是这个骨架的内存版。Codex 在同一骨架上增加了流内抢占，以及工具与流重叠。

## 分叉

|        | DSH                                        | Pi                                        | OpenCode                                   | Codex                                      |
| ------ | ------------------------------------------ | ----------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| 记录   | 会话日志，下一步从日志重建                 | 内存消息数组，函数返回新消息              | SQLite 日志，drain 只问还有没有工作        | 会话 rollout，一个 turn 内多次采样         |
| 工具   | 整段流结束后批量执行                       | 整段消息结束后再跑；默认可并行            | 流里出现 `tool-call` 就 fork，结束再汇合   | 流里放进 `FuturesOrdered`                  |
| 插话   | `next-step` 在步边界，`next-turn` 等这轮停 | steering 进当前内层，follow-up 等本来要停 | `steer` 在步边界，`queue` 等空闲           | 第一次采样不被排队输入插队；steer 可掐断流 |
| 谁再跑 | `kick` 里 `while (turn())`                 | 调用方再调 `runAgentLoop`                 | 会话 `wake`，多次唤醒合成一次 drain        | turn 自己决定要不要再采样                  |
| 失败   | `AbortSignal` 到处检查；半截工具补进日志   | 错误或中止结束这次 run                    | `Cause` 区分中断和失败；没输出才重试同一条 | 同一次采样内重试；压缩失败不丢掉已有回答   |

## 留下什么，不搬什么

DSH 留下日志是请求来源、`next-turn` / `next-step`、turn/step 边界写入日志、失败时补上未完成的工具结果、工具带回的补充上下文进入 `next-step`。不搬 `AbortController`、手写 phase 和成片的 `throwIfAborted`。

Pi 留下一步的形状：截断的工具调用直接失败，不执行；某个工具可以要求整批顺序执行。不把内存数组当成记录，压缩也不只留在循环外的钩子里。

OpenCode 留下实现方式：`Stream` 里 `forkScoped`，结束再汇合，打断则 `interruptAll`，结算放在 `uninterruptibleMask` 里。本地工具调用决定要不要继续。步数到顶后用 `toolChoice: "none"` 再要一次纯文本。不搬 location、`Moved` / `Reloaded` 和整份表结构。跨进程接着跑靠日志，不靠 Effect。

Codex 留下两条约束：一个 turn 的第一次采样不被排队输入插队；压缩失败不能吞掉已经生成的回答。邮箱抢占、guardian、code-mode 先不做。

## 目标形状

- **记录**用 DSH。追加事件，下一步从日志重建。内存投影不够。
- **插话**用 DSH。空闲才取 `next-turn`，步边界才取 `next-step`。
- **工具**用 OpenCode。流里出现调用就 fork，流结束再汇合。截断的调用按 Pi 失败。
- **中断**用 OpenCode。中断和失败分成两种 `Cause`。取消了也要把半截助手消息和未完成的工具写入日志。
- **停止**用两边的交集。没有本地工具调用，且 `next-step` 为空，这个 turn 才结束。
- **重试和压缩**用 Codex 的约束。还没有任何输出才在同一步重试。已经有回答时，压缩失败只记下失败，不回滚回答。

要对照行为时只切换两项，不复制循环：工具是「流里就开工」还是「整段结束再跑」；插话是「步边界插入」「等这轮停」，还是「掐断当前流」。掐断当前流等流式循环跑通再加。

## 当前 Driver 实现

`Agents.create` 为每个 Agent 创建一个 Session 和一个 Driver。Driver 在 Agent 的 Scope 内运行。每次从 Inbox 领取一条 `next-turn` 消息，启动一个 Turn Fiber，等它结束后再领取下一条。Inbox 用 `Ref` 保存待处理消息。空闲的 Driver 等待容量为 1 的 Queue 通知，醒来后读取最新的 Inbox。[Driver](../packages/agent-runtime/src/AgentLoopDriver.ts) · [Inbox](../packages/agent-runtime/src/Inbox.ts)

- `submit(text)` 将消息放进 Inbox，返回消息 ID 和 `await`。Driver 用 `Deferred` 将本轮的回复、错误或中断传给 `await`。它在提交时保存 Effect Context，执行时恢复，因此排队消息能使用各自的 `withOutput` 回调。
- `send(text)` 提交并等待回复。如果调用方中断 `send`，Driver 会撤回仍在排队的消息，或中断该消息对应的 Turn Fiber。单独中断 `submission.await` 只会结束这次等待。
- `activeTurn` 返回当前 Turn 的 ID，空闲时返回 `undefined`。`cancelTurn(turnId)` 找到活动轮次时发出中止请求，等待该 Fiber 收尾后返回 `true`。ID 已过期或 Agent 空闲时返回 `false`。普通排队消息继续按顺序执行。
- `steer(text)` 为活动 Turn 排入一条 `next-step` 消息。`inbox.move(id, "next-step")` 可提前接纳已排队的消息，保留 ID。两者在当前模型响应和工具结算后，由 Loop 一起领取并写入 Session。即使当前响应已经是纯文本回复，有插话且还有步数时也会继续请求模型。已领取的插话共享本轮的最终结果，流式输出沿用本轮发起者的 `withOutput`。
- 空闲或停止接纳插话时，`steer` 返回 `AgentError`，提前排队返回 `false`。Turn 中止、失败或用完步数时，尚未领取的 `next-step` 退出队列，其等待方收到 `AgentError`。`next-turn` 消息按队列继续执行。
- `inbox.list`、`update` 和 `remove` 操作待处理消息。`claim` 将消息移出 Inbox。领取之后，`update` 返回 `false`，`remove` 返回 `undefined`。成功撤回时，等待回复的调用者收到 `AgentError`。
- Driver 的 `admission` 信号量让消息和提交信息一起登记、领取或撤回。`runTurn` 仍使用 `session.turns`，保证同一个 Session 同时只执行一轮，包括直接调用 `runTurn` 的情况。
- Agent 的 Scope 关闭时，中断 Driver 和当前 Turn，并清空 Inbox。仍在排队的提交以 `AgentError` 结束。

`runTurn` 将领取的输入追加为用户消息，从 Session 历史组装每次模型请求。带 `withOutput` 的调用逐段输出正文和 reasoning。中止时，Loop 保存已接收的内容，并为已记录但尚无结果的工具调用补齐结果。`Session.records` 中的 `turn-started` 和 `turn-ended` 共享同一个 Turn ID，结束状态为 `completed`、`failed` 或 `interrupted`。`Session.history` 继续提供原有的对话投影，失败或中断会映射为 `turn-failed`。`maxSteps` 默认不限步数。显式上限须为正安全整数，包含最终文字回复。最后一步请求本地工具会失败，工具不会启动。[AgentLoop](../packages/agent-runtime/src/AgentLoop.ts) · [中止测试](../test/agent/agent-loop.test.ts)

每个成功的 step 在工具结算、回复写入 Session 且本步 Scope 关闭后，领取插话前触发 `etsc/agent/finish-step`。监听器收到 `CompletedStep`（session、turnId、从 1 开始的 step、text、hasToolCalls）。按注册顺序调用，首个明确的 `StepDecision` 生效。监听器失败会使 Turn 失败，已提交的步骤仍保留。失败或中断的步骤不触发该事件。

- 返回 `undefined` 交给后续监听器。无人决策时沿用工具和插话调度。
- 返回 `{ action: "continue" }` 请求再走一步。工具结果和插话共用这一步。达到显式上限时直接返回当前回复。
- 返回 `{ action: "end" }` 正常结束并返回本步文字（仅有工具调用时可能为空）。未领取的插话按 Turn 结束规则清理，普通排队消息留到下一轮。

## 插话、撤回、中止和撤销

当前 Inbox 是进程内的待处理状态。Loop 接纳输入时，才把这条用户消息写入 Session。将来持久化 Inbox 时，提交、编辑、改变消费时机、撤回和领取都应追加事件，由投影算出待处理消息、当前正文和消费时机。DSH 的 `agent/inbox/spliced` 也通过新事件记录队列变化。

| 操作                                       | 作用对象                  | 行为                                         | 当前状态               |
| ------------------------------------------ | ------------------------- | -------------------------------------------- | ---------------------- |
| 撤回 `inbox.remove(id)`                    | 待处理消息                | 结束这条消息的排队和结果等待                 | 已实现                 |
| 改变消费时机 `inbox.move(id, "next-step")` | 待处理消息                | 保留原 ID，让 Loop 在步骤边界领取它          | 已实现                 |
| 插话 `steer(text)`                         | 新输入                    | 为正在执行的 Turn 提交一条 `next-step` 消息  | 已实现                 |
| 中止 `cancelTurn(turnId)`                  | 指定的活动 Turn           | 停止执行，等收尾，保留已产生的输出和工具记录 | 已实现                 |
| 回退 `session.revertBefore(turnId)`        | 最近一个已结算的可见 Turn | 创建历史段并切换当前历史                     | 已实现（原生 Session） |
| 分叉 `session.forkBefore(turnStartSeq)`    | 最近一个已结算的 Turn     | 从该轮开始前的历史创建新 Session             | 已实现（DSH 混跑）     |

### 分步计划

1. **先做按轮中止。** 给活动 Turn 一个稳定 ID。Driver 按 ID 中断对应的 Fiber，并等 Loop 写完结算记录后返回。区分完成、失败和中止，保存已接收的正文和 reasoning，给已经记录但尚未结算的工具调用补上结果。验收时中途停止流式生成，确认半截输出仍可读取，并验证迟到的停止请求不会影响下一轮。
2. **再接步边界插话。** `steer(text)` 提交新的 `next-step` 输入，`inbox.move(id, "next-step")` 提前接纳已有的排队输入并保留它的 ID。两条路径共用同一个领取点。当前模型响应和工具结算完成后，Loop 才接纳插话并组装下一次请求。已领取的消息已经进入执行，界面收到编辑或撤回失败后应保留用户的草稿。验收时先排队一条普通消息，再提交插话，确认插话进入当前 Turn，普通消息等下一轮。
3. **最后做历史版本回退。** 第一版接受最近一个已结算且可见的 Turn 作为目标，创建一个继承目标轮之前历史的新段，再切换当前段。验收时检查原始记录仍在，下一次模型请求排除整轮输入、输出及配对的工具记录。如果以后提供「停止并重来」，由 Driver 在同一个调度操作里完成中止、结算、回退和接纳替换输入，避免其他排队消息在中间被领取。

每一步独立验收后再进入下一步。会话日志的存储方案见下节。Inbox 持久化留待单独设计。

### Session 历史段与投影

参考新版 Codex 的 rollout 切换，原生 Session 在内存中保存多个历史段。每段有独立的 `HistorySegmentId`、自身新增的 `SessionRecord`，以及可选的继承边界 `base: { segmentId, beforeSeq }`。`beforeSeq` 是排他的全局记录序号。初始段的 `base` 为 `null`。

一次回退创建空的新段，引用当前段中目标 `turn-started` 之前的历史，再切换当前段。原有历史段仍然保留。例如原来有 A、B、C，回退 C 后发送 D，新段包含 D，并继承 A、B。再回退 D 后发送 E，当前历史为 A、B、E，原始记录仍包含 A、B、C、D、E。

- 原生 Session 使用一个 `SubscriptionRef<SessionState>` 管理 `currentSegmentId`、`segments` 和 `nextSeq`。创建段与切换指针原子完成。记录序号在整个 Session 内递增，回退后继续使用新序号。
- `Session.records` 返回所有段的原始记录，`Session.historyState` 返回独立的状态快照。`Session.currentRecords` 从当前段追溯继承边界，每次沿引用取截止序号的较小值，拼出有效历史。`Session.history` 继续使用现有的消息投影。
- `Session.revertBefore(turnId)` 与 `runTurn` 共用 `session.turns`。活动轮次占用许可时返回 `SessionError`，空闲时检查目标是否为最近一个已结算的可见 Turn，再切换版本。已中止和失败的完整轮次也可以回退。待处理 Inbox 继续按原有调度策略消费。
- 混跑时，`session.forkBefore(turnStartSeq)` 接受最近一个已结算的 ETSC `turn-started` 或 DSH `turn/start` 记录的 `seq`。DSH 用该序号之前的日志创建新 Session，调用方用返回的 ID 继续对话。原始会话和分叉都可通过 `SessionManager`、`ctx.sessions` 查询。原会话的日志保留完整。
- DSH 的公开消息投影可以修改消息内容，无法移除整轮消息。DSH-backed Session 的 `revertBefore` 和 `historyState` 因此仍返回 `SessionError`。混跑示例用 DSH 的 `deriveMessages()` 和 ETSC 的 `AgentLoop.runTurn()` 验证新会话的历史。[混跑验证](../examples/mixed-runtime/Run.ts)
- 用原版 DSH AgentLoop 续跑时，`ctx.agents.create()` 接收分叉日志作为 `seed`，并为新 Agent 和 Session 分配可用的 ID。DSH 日志会继承分叉点的待处理输入。重试时在 `setup` 中用 `agent.inbox.remove()` 移除被替换的那条消息，再发送新输入。示例检查了下一次模型请求和旧会话的完整日志。[DSH 续跑验证](../examples/mixed-runtime/Dsh.ts)

撤销改变后续投影。工具已经对外产生的副作用依然存在。需要恢复外部状态时，由工具执行相应的补偿操作，并追加其执行结果。

## Session 持久化

`SessionManager.create` 创建新会话。`SessionManager.resume(id)` 打开旧日志并重放为 `Session`。`get` 和 `list` 查看当前进程中已打开的会话。通过 `SessionPersistence.list` 可获取已存日志的 ID。`Agents.create({ provider, model, sessionId })` 让 Agent 接着使用旧会话。

日志保存初始历史段、会话记录和回退操作。回退创建新段并在同一条日志记录里切换当前段。恢复时，Session 用日志计算当前历史，并为崩溃时未结束的轮次补上中止记录。结果未知的工具调用会补一条失败结果。

- 原生 `SessionManager` 通过 `Plugin.requires(SessionPersistence)` 等待存储服务，再用 `yield* SessionPersistence` 得到实现。选型由 profile 决定。同一个服务域挂载一个后端，`@etsc/session-persistence` 提供内存后端，`@etsc/session-persistence-jsonl` 提供磁盘后端。JSONL 的 `root` 和 `compression` 配在它自己的条目下。[默认内存 profile](../examples/chatbot/profile.toml) · [JSONL 配置与迁移](../examples/chatbot/README.md)
- 程序化组装时，给 `sessionManagerPlugin()` 搭配 `memorySessionPersistencePlugin()` 或 `jsonlSessionPersistencePlugin({ root })`。后者从 `@etsc/session-persistence-jsonl` 导入，由宿主提供 Effect 的 `FileSystem` 和 `Path`。[Loader 的 Bun 平台 Layer](../packages/loader/src/Live.ts)
- 每场会话一个带版本的日志。默认使用带校验和的 Zstandard frame。设置 `compression = "none"` 可写纯文本 JSONL。每个存储目录使用一种编码。写入批次同步到文件后才更新 `Session`。打开日志时丢弃最后一个不完整批次，完整批次解码失败会报告错误。
- 写入句柄随 `Scope` 释放。单写者保护以一个后端实例为范围。同一目录使用一个写入进程和一个后端实例。
- 如果以后增加 SQLite 后端，查询和事务通过 `effect/sql` 的 `SqlClient` 执行，宿主提供 SQLite 客户端 Layer。

## 运行时观察与跨端事件

- 原生 `Session.observeHistory` 先给出当前对话历史，之后在记录追加或当前历史段切换时发送新快照。它与 `Session.history` 使用同一套投影。回退会更新这个视图，原始日志继续保留。DSH-backed Session 的调用方可以先检查 `observeHistory` 是否存在。
- `Agent.observeState` 先给出 `{ inbox, activeTurn }`，之后随队列和轮次变化更新。Driver 领走消息并启动轮次时一起发布两个字段。轮次结束时，Driver 先发布结算后的状态，再交付回复或确认中止。Agent 释放后，订阅流结束。

`SubscriptionRef` 提供进程内的当前值和后续变化。WebUI 等跨端客户端通过宿主的传输层接收可序列化的快照。以后可以由 sidecar 将观察流接入 SSE 或 WebSocket，连接和重连时先发送当前快照。DSH 的 `session.observeState` 也提供这种使用语义，它在 Session 日志或 Agent 状态变化后重新取样，再经 Gateway 推送。

后续按消费者需求补运行时事件。比如队列快照只显示某条消息已经离开队列，`claimed` 或 `withdrawn` 事件可以说明原因。轮次结算可以读取 Session 已有的 `turn-ended.status`。需要跨端传递这些动作时，由宿主将事件映射成可序列化的消息。需要在断线后补读的事实适合使用带序号的日志。逐段助手输出用独立的输出流。

Tools 在写入 `tool-started` 前等待 `etsc/tools/pre-execute` 监听器，并在放行后复核工具注册。审批失败时 Loop 写入失败结果，等待期间取消则记录调用未开始。模型请求的失败重试通过 AgentLoop 自己的 `etsc/agent/request-error` 钩子协调。[工具钩子](../packages/agent-runtime/src/Tools.ts) · [请求钩子](../packages/agent-runtime/src/AgentLoopEvents.ts)
