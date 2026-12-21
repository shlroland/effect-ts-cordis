# Headless 宿主接口设计

H1 已实现 [snapshot(agent)](../packages/agent-headless/src/Snapshot.ts) 与 [attach(agent, options?)](../packages/agent-headless/src/Headless.ts)。H2 已接入调度状态、输入归属、回合、工具调用和助手消息。[验收测试](../test/agent/headless.test.ts) 覆盖接入、并行调用、拒绝、取消、写入失败和释放。H3 已实现按来源去重、在途工具视图、历史回退和重连。H4 已完成可选审批与回合控制，见[审批与控制测试](../test/agent/headless-approvals.test.ts)。H5 已提供[两个可运行的宿主](../examples/agent-headless/README.md)和[独立打包验收](../scripts/pack-release.sh)。

每个 Agent 拥有独立的 EventFeed。创建时 `eventCapacity` 默认为每个订阅者 256 条，接入时 `includeReasoning` 默认关闭，同时过滤初始历史、实时增量与已提交消息中的推理内容。直接读取 `snapshot` 和底层订阅仍保留原始内容。接入时先注册，再分别按 Driver 版本和原生 Session 位置过滤已经包含在快照里的更新。

设计取舍延续前一轮源码对比。接口组织参考 [OpenCode 的 Effect SDK](https://github.com/anomalyco/opencode/blob/a03f753648bb9fc535a5323df973d05ed1e60ee8/packages/sdk/src/effect/opencode.ts)，宿主交互参考 [Pi 的会话接口](https://github.com/earendil-works/pi/blob/73180a22aab6da688ef9e6953d225a9293b1c0c6/packages/coding-agent/docs/sdk.md)，一次性任务与长驻交互的划分参考 [DSH Headless](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/bundle/headless/src/index.ts) 和 [SDK Server](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/sdk/server/src/server.ts)。

## 1. 首个可用场景

一个受信任的本地宿主接入已有 Agent，提交“运行测试”，展示模型的实时输出，收到 Shell 审批后允许一次，显示执行结果并拿到最终回复。运行中可以插话、追加任务或取消当前回合。界面关闭再打开时，仍能看到已提交的对话、当前回合、排队输入和待处理审批。

同一套交互支持两种使用方式。

- **一次性任务**由命令持有 Agent 和连接。只需要最终文本时直接调用 `agent.send`。需要实时事件或交互审批时，先接入，再提交，等待本次提交结算后退出。
- **长驻宿主**由应用持有 Agent，各个连接只持有自己的订阅。断开一个窗口只释放对应的资源。宿主负责决定何时取消任务和销毁 Agent。

首版面向进程内 Effect 调用。HTTP、SSE、JSON-RPC、终端渲染、远程鉴权、跨进程订阅和逐 Token 持久化以后单独设计。二进制构建实验、双向通信原型和接入边界见[宿主与 RPC 调研](AGENT-HOST-RPC.md)。

## 2. 已有能力与缺口

| 模块                                                                | 已有行为                                                           | 宿主接入要点                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| [Agents](../packages/agent-runtime/src/Agents.ts)                   | 创建、按 sessionId 恢复、查找活动 Agent、按 Scope 释放和关闭事件源 | 保持 Agent 与宿主连接的生命周期独立      |
| [AgentLoopDriver](../packages/agent-runtime/src/AgentLoopDriver.ts) | 发布带版本的活动回合、队列和提交归属，支持指定回合插话和取消       | 从当前视图传入目标回合                   |
| [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts)             | 关联工具、回合、模型增量与原生提交位置，保留 withOutput            | 保持现有输出回调兼容                     |
| [Session](../packages/agent-runtime/src/Session.ts)                 | 历史段切换通知、带位置的历史和在途工具视图、中断恢复               | 保持 DSH 兼容会话的能力边界              |
| [Approval](../packages/agent-permissions/src/Approval.ts)           | 待审批列表、答复、超时、取消、会话级刷新通知                       | 受信任宿主按会话接入，重连时重新核对待办 |
| [Headless](../packages/agent-headless/src/Snapshot.ts)              | 先订阅再读快照，按来源去重，历史回退后刷新，慢消费者独立失败       | 仅为受信任连接传入 Approval              |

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

| 意图             | 接口与语义                                                                                                                        |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 新建             | `agents.create(options)`，在拥有 Agent 的 Scope 内调用                                                                            |
| 接入运行中的会话 | `agents.get(sessionId)` 后 `attach(agent)`。已有活动 Agent 时再次创建会失败                                                       |
| 恢复历史         | 没有活动 Agent 时由宿主显式调用 `agents.create({ ...options, sessionId })`                                                        |
| 排队             | `agent.submit(text)` 返回提交 ID 和等待结果的 Effect。使用现有 next-turn 语义                                                     |
| 插话             | `agent.steer(text, { expectedTurnId })` 在同一许可内校验回合和接纳状态再入队。过期时返回 AgentError                               |
| 编辑或撤回       | `agent.inbox.update/remove` 只处理未领取的输入。用 `agent.inbox.move(id, "next-step", { expectedTurnId })` 移动，过期时返回 false |
| 取消             | `agent.cancelTurn(turnId)` 等待匹配回合清理完毕，过期 ID 返回 false。后续排队任务继续                                             |
| 断开             | 释放连接 Scope。Agent 所有者才负责 `agent.dispose`                                                                                |

区分四个时刻。提交成功表示消息已入队。消息被领取后才确定执行回合。提交者通过 `submission.await` 获得该次结果。一次状态观察中活动回合为空且队列为空，才表示当时空闲。空闲随后仍可能变化。

一轮可接纳多次插话，已领取的插话共享最终回复。即使当前 Driver 从首条消息 ID 构造 TurnId，也要分开使用 `PendingMessageId` 与 `TurnId`。中断 `submission.await` 只停止等待，中断 `send` 可能撤回或取消工作。长驻连接优先使用 `submit`。

## 4. 事件从哪里产生

Runtime 定义 RuntimeEvent，每个 Agent 在自身 Scope 创建一个 [EventFeed](../packages/event/README.md)，对宿主仅暴露订阅能力。Headless 订阅并映射成宿主协议。禁止 Runtime 引用 Headless 的类型、队列和实现。继续保留面向插件的 `AgentLoopEvents` 以及已有 `withOutput`。

| 来源          | 候选事件                                     | 发出时机与用途                                                             |
| ------------- | -------------------------------------------- | -------------------------------------------------------------------------- |
| Driver        | `state-changed`、`input-claimed`             | 发布当前调度状态，以及某次提交归属的回合。状态变化携带完整的活动回合和队列 |
| TurnWriter    | `turn-started`、`turn-ended`                 | 记录提交成功后发布。结束状态为 completed、failed、interrupted              |
| AgentLoop     | `text-delta`、`reasoning-delta`              | 读取模型增量时发布。携带 turnId、step、blockId，推理内容由宿主显式选择     |
| TurnWriter    | `tool-queued`、`tool-started`、`tool-result` | 依次对应已接纳、获准开始、结果已提交。允许并行工具交错和未开始就失败       |
| TurnWriter    | `assistant-committed`                        | 用已提交内容替换同一步的临时文本。保留中断或不完整标记                     |
| TurnWriter    | `turn-error`                                 | 回合开始或结束标记写入失败，phase 区分 start 和 end                        |
| Session（H3） | `history-changed`                            | 历史段切换时重读投影                                                       |
| 可选审批接入  | `approvals-changed`                          | 通知宿主刷新本会话的待审批列表。等待用户输入不阻塞通用事件消费             |

### 事件语义

- 首版使用带 `kind` 的判别联合，沿用 Session 的命名和结果结构。用 Effect Schema 定义需要跨边界传递的载荷。避免暴露原始 Effect Cause、插件对象和可变的内部引用。
- 同一回合有多次模型请求，同一步内工具调用 ID 唯一。实时工具按 `turnId + step + callId` 关联，内容块再区分类型与 blockId。单独的 sessionId 不能标识一次生成。
- Driver 在领取输入时发布 `input-claimed`，携带提交 ID、实际回合、领取时的文本和目标。首条输入先通知再运行回合。插话在步骤之间领取。撤回的输入只改变队列。领取不保证用户消息已持久化。
- [TurnWriter](../packages/agent-runtime/src/TurnWriter.ts) 在原生 Session 写入许可内投递提交事件。兼容会话用步骤内的独立许可串行化写入和通知。工具执行仍可并行。只有 append 成功才发布对应事件。step、callId 等关联信息由 Loop 在运行时补齐，沿用现有日志格式，兼容原生和 DSH 会话。模型增量直接发布，保留提交者自己的 `withOutput`。
- 工具可以在模型输出期间开始。只保证同一调用的因果顺序和同一来源的提交顺序。异步审批通知与工具事件之间不承诺全局顺序。
- `session.history` 会过滤 turn-started 和 tool-started，合并工具调用，重排显示内容。严禁按历史数组长度计算新事件。首版对无法增量解释的变化重新读取投影。
- `turn-ended` 是会话记录。持久化失败时这条记录本身可能写不进去，提交方仍需收到失败，观察者可从调度状态和错误通知恢复。宿主不能只等某一条事件退出。

## 5. 接入、快照和重连

`snapshot(agent)` 先读 Driver，再读 Session。两次读取之间回合可能推进，两个来源分别核对自己的版本。宿主可以用 `attach` 重新接入仍在运行的 Agent，跨进程恢复则先用原 sessionId 创建 Agent。

1. `agent.events.open` 在连接 Scope 中注册有界队列。拿到初始快照后调用 `check` 检查这段时间是否已经溢出。接入失败立即释放订阅。运行中的消费者溢出时流以同一类错误结束。
2. Driver 的 `stateSnapshot` 同时返回活动回合、队列与 `version`。同一次领取产生的状态更新和输入归属共享版本。接入时跳过版本不高于初始值的调度事件。版本仅在本次 Agent 生命周期有效。
3. 原生会话标记为 `recovery: "versioned"`。`timeline.snapshot` 从同一份 Session 状态生成历史、`position`、`activeStep` 和 `pendingTools`。后两项从原始记录推导，与异常退出恢复共用同一套判断。工具状态分为已排队和已开始，收到结果后移除。
4. 提交事件携带写入后的 `segmentId` 与 `nextSeq`。同段只接受更新的位置。用户消息、上下文等记录也占用序号，事件序号可以有间隔。模型增量只保留当前回合当前步骤的部分，提交时用整段结果替换。中途接入无法重放订阅之前尚未提交的文本。
5. 回退会创建新历史段，`nextSeq` 可以不变。收到从当前段切出的 `history-changed` 时重新读取最新会话快照，宿主用事件中的 `snapshot` 替换历史和在途工具并清除临时文本。慢消费者跨过多次回退时直接切到最新段，忽略已失效的中间段。
6. DSH 兼容会话标记为 `recovery: "unversioned"`，保留调度版本、历史和实时事件。缺少原生位置和在途工具视图，接入时历史与实时事件可能重叠。

| 情况                   | 恢复范围                                                                                                 |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| UI 断开，Agent 仍存活  | 重新接入同一 Agent，读取调度状态、已提交历史、在途调用和仍有效的审批                                     |
| 应用进程重启           | 通过持久化后端重新打开 Session。原生恢复逻辑补齐中断记录。内存队列、原有等待句柄、待审批和会话授权不恢复 |
| 工具已经开始但缺少结果 | 显示结果未知，提示检查外部变化。避免自动重跑可能有副作用的调用                                           |

## 6. 审批接入

沿用 [权限决策](adr/0006-tool-permissions.md)。宿主负责装配可选审批能力。Headless 主入口可在完全未安装权限包时加载。通过 `attach(agent, { approval })` 显式启用[审批适配器](../packages/agent-headless/src/Approvals.ts)。默认连接不包含审批入口或审批通知。

1. 需要权限的宿主先等待 Permission 服务就绪。交互模式显式配置 `interactive = true`，宿主提供应答 UI。默认非交互模式遇到 ask 会立即失败。
2. `approval.changes(sessionId)` 先注册 requested 和 resolved，再由连接读取 `connection.approvals.initial`。单槽队列合并连续通知。收到 `approvals-changed` 后重读 `connection.approvals.pending` 替换列表，避免异步通知晚到时重新打开过期请求。按 sessionId 隔离，显式 Skill 调用可能没有 turnId 或 callId。
3. 单独处理审批输入。用户考虑期间仍继续消费输出和其他审批。只向受信任的审批端提供命令和资源详情。
4. 使用 `connection.approvals.respond(id, decision)` 答复，或用 `connection.approvals.cancel(id)` 取消单个请求。适配器绑定当前 sessionId。支持 allow-once、allow-session、reject。仅单次许可的请求不展示会话许可。过期或重复应答返回 false，宿主刷新待办。
5. 拒绝、超时和取消关闭待办。工具拒绝可以产生失败结果并让模型继续。关闭连接 Scope 后该连接无法继续答复，其他连接仍可处理待办。使用 `agent.cancelTurn(turnId)` 中断整个回合时，该回合等待中的审批随之关闭。

## 7. 消费速度和错误隔离

每次接入调用 `yield* agent.events.open`，复用 `@etsc/event` 的独立有界队列和 Stream。观察入口在临界区只做轻量、非阻塞投递，禁止在此处等待渲染、网络、审批或队列空间。

- 消费者过慢时只结束该连接，并返回可识别的溢出错误。错误信号不能依赖向已满的队列再塞一条普通消息。宿主重新接入并刷新快照。
- 连接退出时注销观察者并释放缓冲。Agent 销毁时所有关联流结束。宿主渲染失败与任务失败分别处理。
- 队列容量根据长输出和并行工具测试确定。限制条数并不能限制单条工具结果的体积，首版避免在多个事件内重复携带完整结果。
- 保留现有输出回调兼容性。给同一个视图同时接入回调和事件流会重复显示文本，示例只选用一个来源。

## 8. 实施与验收

| 批次                    | 交付物                                                        | 关键验收                                                                                                 |
| ----------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1. 接入与文本（已完成） | Runtime 事件源、Headless.attach、复用 EventFeed、最小事件类型 | 模拟模型在提交后立刻输出仍收到第一段。两名观察者互不影响。关闭其一后继续生成。关闭 Agent 后流结束        |
| 2. 回合与工具（已完成） | 已提交事件、输入归属、工具关联、异常收尾                      | 同一步两次调用可交错。拒绝没有 started。工具失败可以继续。中断保留部分输出。写入失败时不宣告成功         |
| 3. 快照与恢复（已完成） | 同源版本、当前回合工具视图、重入、溢出处理                    | 在接入的各个间隙主动推进回合。重复或漏收均可检测。覆盖回退、慢消费者、JSONL 重启和兼容会话限制           |
| 4. 审批与控制（已完成） | 可选审批接入、指定回合插话、取消与撤回                        | 审批期间重连、并发待办、重复应答、跨会话、超时。回合 A 结束后发给 A 的插话不能进入 B。取消 A 后 B 可继续 |
| 5. 示例与打包（已完成） | 一次性与长驻宿主示例、包使用说明、打包验证                    | 同一模拟任务跑通两种模式。未安装权限包仍可使用基本接入。架构测试继续禁止 Runtime 反向依赖                |

并发测试用 Deferred 控制接入、提交、审批和释放顺序。验收观察宿主收到的内容、最终会话记录与工具实际执行次数。[示例测试](../test/agent/headless-examples.test.ts) 使用同一模拟任务比较一次性命令和长驻宿主。一次性命令持有 Agent 并等待事件流排空。长驻应用在审批期间切换窗口，重新接入后答复，再通过下一轮对话确认同一条工具结果仍可读取。

`bun run pack:release` 将两个消费项目放在同级临时目录，避免依赖解析时从父目录找到另一套安装。精简项目只安装 Headless、Runtime、必要的底层包和 Effect，确认无法解析权限包后运行一次性示例并检查类型。完整项目运行两种宿主的集成测试，覆盖审批通过和拒绝。[架构测试](../test/architecture/dependencies.test.ts) 持续检查 Runtime 的依赖方向和 Headless 的可选审批边界。
