# Headless 宿主接口设计草案

H1 已实现 [snapshot(agent)](../packages/agent-headless/src/Snapshot.ts) 与 [attach(agent, options?)](../packages/agent-headless/src/Headless.ts)。H2 已接入调度状态、输入归属、回合、工具调用和助手消息。[验收测试](../test/agent/headless.test.ts) 覆盖接入、并行调用、拒绝、取消、写入失败和释放。H3 至 H5 仍为提案。

每个 Agent 拥有独立的 EventFeed。创建时 `eventCapacity` 默认为每个订阅者 256 条，接入时 `includeReasoning` 默认关闭，同时过滤初始历史、实时增量与已提交消息中的推理内容。直接读取 `snapshot` 和底层订阅仍保留原始内容。H1 先注册再读历史，接入期间提交的消息可能与实时增量重叠。按版本去重留给 H3。

设计取舍延续前一轮源码对比。接口组织参考 [OpenCode 的 Effect SDK](https://github.com/anomalyco/opencode/blob/a03f753648bb9fc535a5323df973d05ed1e60ee8/packages/sdk/src/effect/opencode.ts)，宿主交互参考 [Pi 的会话接口](https://github.com/earendil-works/pi/blob/73180a22aab6da688ef9e6953d225a9293b1c0c6/packages/coding-agent/docs/sdk.md)，一次性任务与长驻交互的划分参考 [DSH Headless](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/bundle/headless/src/index.ts) 和 [SDK Server](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/sdk/server/src/server.ts)。

## 1. 首个可用场景

一个受信任的本地宿主接入已有 Agent，提交“运行测试”，展示模型的实时输出，收到 Shell 审批后允许一次，显示执行结果并拿到最终回复。运行中可以插话、追加任务或取消当前回合。界面关闭再打开时，仍能看到已提交的对话、当前回合、排队输入和待处理审批。

同一套交互支持两种使用方式。

- **一次性任务**由命令持有 Agent 和连接。只需要最终文本时直接调用 `agent.send`。需要实时事件或交互审批时，先接入，再提交，等待本次提交结算后退出。
- **长驻宿主**由应用持有 Agent，各个连接只持有自己的订阅。断开一个窗口只释放对应的资源。宿主负责决定何时取消任务和销毁 Agent。

首版面向进程内 Effect 调用。HTTP、SSE、JSON-RPC、终端渲染、远程鉴权、跨进程订阅和逐 Token 持久化以后单独设计。

## 2. 已有能力与缺口

| 模块                                                                | 已有行为                                                           | 本次要补的部分                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| [Agents](../packages/agent-runtime/src/Agents.ts)                   | 创建、按 sessionId 恢复、查找活动 Agent、按 Scope 释放和关闭事件源 | 保持 Agent 与宿主连接的生命周期独立          |
| [AgentLoopDriver](../packages/agent-runtime/src/AgentLoopDriver.ts) | 消息队列、插话、取消、提交结果，发布活动回合、队列和提交归属       | 原子校验插话目标，提供状态版本号             |
| [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts)             | 关联工具、回合、模型增量与已提交消息，保留 withOutput              | 与 Session 提交位置关联                      |
| [Session](../packages/agent-runtime/src/Session.ts)                 | 已提交记录、分段、历史投影、中断恢复                               | 提供具有位置标识的已提交变更，处理历史段切换 |
| [Approval](../packages/agent-permissions/src/Approval.ts)           | 待审批列表、答复、超时、取消、通知                                 | 受信任宿主按会话接入，重连时重新核对待办     |
| [Headless](../packages/agent-headless/src/Snapshot.ts)              | 先订阅，再读取调度状态与历史。慢消费者独立失败                     | 重连时根据版本核对并去重                     |

保留 [单一 Driver 的决策](adr/0004-one-agent-loop-driver.md)。Runtime 持有执行状态，Session 持有历史，Approval 持有待办。Headless 只保存每个连接所需的缓冲与位置，不再维护一份可独立修改的会话。

## 3. 宿主 API

已提供 `snapshot(agent)` 和 `attach(agent, options?)` 两个 Effect 函数。只有需要共享依赖、配置或替换实现时再提取 Service 和 Layer。每次接入分配一个独立连接，由调用方 Scope 释放。

```ts
import * as Headless from "@etsc/agent-headless"
import { Effect, Stream } from "effect"

const run = Effect.scoped(Effect.gen(function*() {
  const connection = yield* Headless.attach(agent)
  yield* renderInitial(connection.initial)
  yield* connection.events.pipe(
    Stream.runForEach(renderEvent),
    Effect.forkScoped
  )
  const submission = yield* agent.submit("运行测试")
  return yield* submission.await
}))
```

这是调用形状示意。示例省略了订阅失败恢复和审批处理。若一次性命令还要输出完整的事件序列，需在退出 Scope 前确认消费方已处理本次终态，不能只等待提交结果。`attach` 返回时订阅必须已经注册完成，不能依赖消费 Fiber 恰好先启动。一个连接的事件流由一个消费者读取，多个观察者各自接入。

| 意图             | 接口与语义                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 新建             | `agents.create(options)`，在拥有 Agent 的 Scope 内调用                                                                  |
| 接入运行中的会话 | `agents.get(sessionId)` 后 `attach(agent)`。已有活动 Agent 时再次创建会失败                                             |
| 恢复历史         | 没有活动 Agent 时由宿主显式调用 `agents.create({ ...options, sessionId })`                                              |
| 排队             | `agent.submit(text)` 返回提交 ID 和等待结果的 Effect。使用现有 next-turn 语义                                           |
| 插话             | 提议增加 `agent.steer(text, { expectedTurnId })`。在 Driver 的 admission 许可内校验活动回合和接纳状态，再写入 next-step |
| 编辑或撤回       | 复用 `agent.inbox.update/remove`。消息已被领取时报告未修改。若暴露把消息移动到 next-step 的操作，同样校验目标回合       |
| 取消             | `agent.cancelTurn(turnId)` 等待匹配回合清理完毕，过期 ID 返回 false。后续排队任务继续                                   |
| 断开             | 释放连接 Scope。Agent 所有者才负责 `agent.dispose`                                                                      |

区分四个时刻。提交成功表示消息已入队。消息被领取后才确定执行回合。提交者通过 `submission.await` 获得该次结果。一次状态观察中活动回合为空且队列为空，才表示当时空闲。空闲随后仍可能变化。

一轮可接纳多次插话，已领取的插话共享最终回复。即使当前 Driver 从首条消息 ID 构造 TurnId，也要分开使用 `PendingMessageId` 与 `TurnId`。中断 `submission.await` 只停止等待，中断 `send` 可能撤回或取消工作。长驻连接优先使用 `submit`。

## 4. 事件从哪里产生

Runtime 定义 RuntimeEvent，每个 Agent 在自身 Scope 创建一个 [EventFeed](../packages/event/README.md)，对宿主仅暴露订阅能力。Headless 订阅并映射成宿主协议。禁止 Runtime 引用 Headless 的类型、队列和实现。继续保留面向插件的 `AgentLoopEvents` 以及已有 `withOutput`。

| 来源               | 候选事件                                     | 发出时机与用途                                                             |
| ------------------ | -------------------------------------------- | -------------------------------------------------------------------------- |
| Driver             | `state-changed`、`input-claimed`             | 发布当前调度状态，以及某次提交归属的回合。状态变化携带完整的活动回合和队列 |
| TurnWriter         | `turn-started`、`turn-ended`                 | 记录提交成功后发布。结束状态为 completed、failed、interrupted              |
| AgentLoop          | `text-delta`、`reasoning-delta`              | 读取模型增量时发布。携带 turnId、step、blockId，推理内容由宿主显式选择     |
| TurnWriter         | `tool-queued`、`tool-started`、`tool-result` | 依次对应已接纳、获准开始、结果已提交。允许并行工具交错和未开始就失败       |
| TurnWriter         | `assistant-committed`                        | 用已提交内容替换同一步的临时文本。保留中断或不完整标记                     |
| TurnWriter         | `turn-error`                                 | 回合开始或结束标记写入失败，phase 区分 start 和 end                        |
| Session（H3）      | `history-changed`                            | 历史段切换时重读投影                                                       |
| 可选审批接入（H4） | `approvals-changed`                          | 通知宿主刷新本会话的待审批列表。等待用户输入不阻塞通用事件消费             |

### 事件语义

- 首版使用带 `kind` 的判别联合，沿用 Session 的命名和结果结构。用 Effect Schema 定义需要跨边界传递的载荷。避免暴露原始 Effect Cause、插件对象和可变的内部引用。
- 同一回合有多次模型请求，同一步内工具调用 ID 唯一。实时工具按 `turnId + step + callId` 关联，内容块再区分类型与 blockId。单独的 sessionId 不能标识一次生成。
- Driver 在领取输入时发布 `input-claimed`，携带提交 ID、实际回合、领取时的文本和目标。首条输入先通知再运行回合。插话在步骤之间领取。撤回的输入只改变队列。领取不保证用户消息已持久化。
- [TurnWriter](../packages/agent-runtime/src/TurnWriter.ts) 将同一步内的 Session 写入和对应通知串行化，工具执行仍可并行。只有 append 成功才发布对应事件。step、callId 等关联信息由 Loop 在运行时补齐，沿用现有日志格式，兼容原生和 DSH 会话。模型增量直接发布，保留提交者自己的 `withOutput`。
- 工具可以在模型输出期间开始。只保证同一调用的因果顺序和同一来源的提交顺序。异步审批通知与工具事件之间不承诺全局顺序。
- `session.history` 会过滤 turn-started 和 tool-started，合并工具调用，重排显示内容。严禁按历史数组长度计算新事件。首版对无法增量解释的变化重新读取投影。
- `turn-ended` 是会话记录。持久化失败时这条记录本身可能写不进去，提交方仍需收到失败，观察者可从调度状态和错误通知恢复。宿主不能只等某一条事件退出。

## 5. 接入、快照和重连

现有 `snapshot(agent)` 保留为便捷读取。它先读 Driver 再读 Session，期间回合可能推进。首版目标是接入后可收敛到正确状态，不承诺所有服务在同一时刻完成原子快照。

1. 在连接 Scope 中注册实时事件并建立有界队列。注册完成后再读各个来源。接入失败立即释放已申请的资源。
2. Driver 的状态与版本号一起读取。原生 Session 从同一份不可变状态读取当前段、下一条记录序号和对应历史。避免分别调用 history 与 historyState 拼接不同时间的结果。
3. 返回初始状态和事件流。过滤已包含在快照里的同源更新。Driver 按版本号判断，Session 按相同历史段及记录位置判断。实时文本属于临时显示，收到对应的提交消息后整段替换，避免重复拼接。
4. 历史段变化时丢弃旧段的增量并刷新。审批通知只触发重读待办，按请求 ID 更新。接入过程中队列溢出时明确报告需要重新接入。
5. 原生 Session 可以提供上述位置。DSH 兼容会话当前没有原生 historyState，先支持读取已有历史。无法提供可靠增量接入时显式声明能力限制，不能伪造位置。

初始视图应能区分已排队和已开始的工具，原生会话可从当前回合的已提交记录构造在途工具列表。首版不缓存整段未提交文本。中途接入只能看到之后的增量，已提交时再获得完整内容。

| 情况                   | 恢复范围                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| UI 断开，Agent 仍存活  | 重新接入同一 Agent，读取调度状态、已提交历史、在途调用和仍有效的审批                                     |
| 应用进程重启           | 通过持久化后端重新打开 Session。原生恢复逻辑补齐中断记录。内存队列、原有等待句柄、待审批和会话授权不恢复 |
| 工具已经开始但缺少结果 | 显示结果未知，提示检查外部变化。避免自动重跑可能有副作用的调用                                           |

## 6. 审批接入

沿用 [权限决策](adr/0006-tool-permissions.md)。宿主负责装配可选审批能力。Headless 主入口可在完全未安装权限包时加载。第一版可让宿主直接组合 `Approval` 与连接，等到多个宿主需要复用时再提取共享适配器。

1. 需要权限的宿主先等待 Permission 服务就绪。交互模式显式配置 `interactive = true`，宿主提供应答 UI。默认非交互模式遇到 ask 会立即失败。
2. 先订阅 requested 和 resolved，再读取 `approval.pending`。两类通知均触发刷新，避免异步通知晚到时重新打开过期请求。按 sessionId 隔离，显式 Skill 调用可能没有 turnId 或 callId。
3. 单独处理审批输入。用户考虑期间仍继续消费输出和其他审批。只向受信任的审批端提供命令和资源详情。
4. 用绑定的 sessionId、请求 id 和决定调用 `approval.respond`。支持 allow-once、allow-session、reject。仅单次许可的请求不展示会话许可。过期或重复应答返回 false，宿主刷新待办。
5. 拒绝、超时和取消关闭待办。工具拒绝可以产生失败结果并让模型继续。连接断开不默认批准，也不自动取消其他连接仍可处理的请求。

## 7. 消费速度和错误隔离

每次接入调用 `yield* agent.events.subscribe`，复用 `@etsc/event` 的独立有界队列和 Stream。观察入口在临界区只做轻量、非阻塞投递，禁止在此处等待渲染、网络、审批或队列空间。

- 消费者过慢时只结束该连接，并返回可识别的溢出错误。错误信号不能依赖向已满的队列再塞一条普通消息。宿主重新接入并刷新快照。
- 连接退出时注销观察者并释放缓冲。Agent 销毁时所有关联流结束。宿主渲染失败与任务失败分别处理。
- 队列容量根据长输出和并行工具测试确定。限制条数并不能限制单条工具结果的体积，首版避免在多个事件内重复携带完整结果。
- 保留现有输出回调兼容性。给同一个视图同时接入回调和事件流会重复显示文本，示例只选用一个来源。

## 8. 实施与验收

| 批次                    | 交付物                                                        | 关键验收                                                                                                 |
| ----------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1. 接入与文本（已完成） | Runtime 事件源、Headless.attach、复用 EventFeed、最小事件类型 | 模拟模型在提交后立刻输出仍收到第一段。两名观察者互不影响。关闭其一后继续生成。关闭 Agent 后流结束        |
| 2. 回合与工具（已完成） | 已提交事件、输入归属、工具关联、异常收尾                      | 同一步两次调用可交错。拒绝没有 started。工具失败可以继续。中断保留部分输出。写入失败时不宣告成功         |
| 3. 快照与恢复           | 同源版本、当前回合工具视图、重入、溢出处理                    | 在接入的各个间隙主动推进回合。重复或漏收均可检测。覆盖回退、慢消费者、JSONL 重启和兼容会话限制           |
| 4. 审批与控制           | 可选审批接入、指定回合插话、取消与撤回                        | 审批期间重连、并发待办、重复应答、跨会话、超时。回合 A 结束后发给 A 的插话不能进入 B。取消 A 后 B 可继续 |
| 5. 示例与打包           | 一次性与长驻宿主示例、包使用说明、打包验证                    | 同一模拟任务跑通两种模式。未安装权限包仍可使用基本接入。架构测试继续禁止 Runtime 反向依赖                |

并发测试用 Deferred 控制接入、提交、审批和释放顺序。验收观察宿主收到的内容、最终会话记录与工具实际执行次数。首批先跑通文本和作用域，后续按真实消费需求扩展事件集合。
