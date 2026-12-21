# Pi Durable 与 Effect Workflow 的恢复机制

2026-12-20 · 源码调研与离线实验 · ETSC `52d1c4c` · 本文是选型建议，尚未变更运行时。

## 后续开发备忘

**当前暂缓 Durable 开发。** [功能路线](AGENT-FEATURE-PLAN.md#近期优先级与-durable-暂缓决定)优先推进 Agent Host、PTC 与 Goal。沿用[单一 Driver](adr/0004-one-agent-loop-driver.md)和[宿主持有 Agent](adr/0007-headless-connections.md)的设计。本文后续的 Workflow 集成方案和实验用于将来选型。

重新评估时，先确认用户希望恢复到哪一步。

- **客户端断线，宿主仍在运行。** 通过 Headless 重新订阅并读取快照，避免再次提交任务。
- **宿主重启，允许新开一轮继续。** 参考 T3 Code 的 [RestartContinuation](https://github.com/pingdotgg/t3code/blob/e9706b797d4caab831578eff73275992389bdf60/apps/server/src/orchestration-v2/RestartContinuation.ts#L231-L336)，检查停止意图、更新的 Turn、续行授权和重试上限，保留新旧 Turn 的关联。Workflow 可参考 [workflowAgent](https://github.com/pingdotgg/t3code/blob/e9706b797d4caab831578eff73275992389bdf60/apps/server/src/workflows/workflowAgent.ts#L244-L349)，按稳定标识启动或关联 Turn，再等待结果。
- **必须在原 Turn 内继续。** 参考 Pi Durable 的检查点、工具意图和 PTC 重放。届时再决定 Driver、Session、审批与工具执行需要开放哪些接口。

近期设计相关接口时保留五项约束。

1. 同一次提交和工具操作在重试时沿用稳定标识，用户主动重做时分配新标识。
2. 区分用户主动停止、意外中断和执行失败。单凭 `interrupted` 无法决定是否自动续跑。
3. 允许工具声明重放策略。外部操作结果未知时先核对，避免重复写入。
4. 明确 Session 历史与执行状态各自在何时提交，以及崩溃后如何核对两者。
5. Workflow、Goal、Recovery 可独立启用。恢复目标或等待状态不自动授予继续执行的权限。

待定事项包括持久化提交与去重协议、SQLite 与 JSONL 的分工、Workflow 执行粒度、插件拆包及 PTC 恢复方式。暂不为这些候选方案重构 AgentLoop。

最容易误用的接口是把 `agent.send()` 整体包成一个可重试 Activity。工具写文件后进程退出，Workflow 可能尚未保存结果。重启后再次提交同一输入，就可能产生第二次写入。即使开启 SQL 事务，文件仍会写两次。本文在两个独立进程中复现了这个窗口。

## 1. 研究范围

- [Pi Durable 1.10.0](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/package.json) 固定在 [48ea5afa](https://github.com/earendil-works/pi/tree/48ea5afad39f2386efe8381078c36debc27df697/packages/durable)。研究的是实验性独立 Harness，不能把这些保证推广到默认的 Pi Coding Agent。
- [Effect 4.1.4](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/package.json) 固定在 [289a53f7](https://github.com/Effect-TS/effect/tree/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect)。以项目已安装的 `effect/workflow`、`effect/cluster` 为准，实验目录的六个核心源文件与项目版本逐字节一致。两模块均标记为 unstable。
- 本文用 ETSC 的术语。Pi 的一次 run 大致对应 ETSC 的 Turn，Pi 的一次 generation 及相关工具调用大致对应一个 Step。Workflow 的 Activity 粒度由应用决定。

| 问题               | Pi Durable                                      | Effect Workflow 4.1.4                         | ETSC 的选择                                  |
| ------------------ | ----------------------------------------------- | --------------------------------------------- | -------------------------------------------- |
| 谁知道下一步做什么 | Task 显式写入 phase、checkpoint、等待对象       | 恢复时重新进入 handler，按标识复用记录        | Goal 用 Workflow，Step 交给单一 Driver       |
| 接收输入           | Conversation 内按 requestId 去重并持久排队      | tag 和业务幂等键确定一次执行                  | 单独定义用户提交 ID，区分重试与新指令        |
| 保存边界           | 同一事务可写 Entry、Document、Task、Submission  | 能记录 Activity 结果，Cluster 可接入 SQL 事务 | 明确唯一写入者，处理 JSONL 与 SQL 之间的中断 |
| 工具未确认完成     | 记录调用意图，默认不重跑不安全调用              | 未完成的 Activity 可能再次执行                | 工具层判断可否重试，结果未知时暂停核对       |
| 外部等待           | Gate、park、signal、睡眠                        | DurableDeferred、DurableClock                 | 审批绑定调用与环境，唤醒后重新校验           |
| 版本变化           | Task 定义版本、迁移、阻塞原因，Code Mode 有指纹 | 依赖稳定的标识和可解码结果                    | 工作流定义按版本共存，未知版本停止自动恢复   |
| 程序执行           | QuickJS 加结果交付日志及嵌套任务                | 无 JavaScript 执行现场或调用顺序协议          | PTC 单独决定是否支持脚本重放                 |

## 2. Pi Durable 如何把一次输入执行到底

### 接纳输入和启动模型

1. [submissions.ts](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/submissions.ts#L210-L307) 在事务内按 conversation 和 requestId 查找旧提交。忙时可以排队或拒绝，空闲时在同一次提交中放置输入并启动任务。重复请求可以重新取得同一个 Submission。应用要为新意图分配新 ID。
2. [generation.ts](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/generation.ts#L1196-L1252) 的 `startToolRound` 一次提交 Assistant 消息、工具槽位、子任务和父任务等待条件。并行时可创建多个子任务，串行时只创建第一个并记录余下的调用 ID。父任务等待 `allSettled`。崩溃后可区分“计划了哪些调用”和“哪些调用已有任务”。
3. [Session Writer](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/session/writer.ts#L72-L81) 可将多个逻辑提交合并写入并按顺序发布。需要区分关键状态和流式进度。[Session 内核](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/session/session.ts#L181-L207) 允许部分进度先在内存可见，延迟持久化。不能从界面显示的最后一个字符推断恢复点。
4. 如果进程在模型请求中退出，[恢复分支](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/generation.ts#L578-L652) 会把已有片段记为中止，按重试额度和退避决定是否再请求。已有异步响应标识时可继续轮询。重启次数上限防止同一状态反复导致崩溃。这里不能保证供应商只计费一次。

### 工具授权和执行之间的分界

[工具任务](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/tool.ts#L166-L305) 把“还在等待许可”和“外部操作可能已发生”分开处理。

- **意图之前**，准备参数、校验、执行 Hook。[Gate 等待](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/tool.ts#L344-L383) 会保存睡眠条件，唤醒后重走调用检查。
- **启动之前**，[commitIntent](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/tool.ts#L402-L424) 保存最终参数和重放策略。崩溃可能发生在意图落盘后、外部动作开始前。宁可保守地报告执行结果不明，也不能假定外部动作一定没有发生。
- **意图之后**，只有旧记录与当前工具都声明 `replay: "safe"` 才允许重跑。否则向模型返回 interrupted，并尽量带回已保存的部分输出。[恢复测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/harness-tools-recovery.test.ts#L109-L243) 还覆盖运行环境和工具选择变化。此策略仍依赖工具作者正确声明幂等性。
- **外部任务已经启动**，可以 park 并存入 jobId，再由信号或定时器唤醒。启动成功到保存 jobId 之间仍有空窗，最好在启动前生成可向对端查找的操作键。[工具等待测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/harness-tool-parks.test.ts)

### 任务树和插件变更

[TaskState](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/types.ts#L684-L741) 显式区分 pending、running、waiting、sleeping、completing 和 terminal。父任务可先得到结果，等其拥有的子工作结束后再进入终态。取消等待、取消任务、回收子任务有各自的处理路径。[调度器](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/harness/scheduler.ts#L482-L562) 重新加载仍存活的记录，并对定义缺失、实现过旧或迁移失败给出阻塞原因。[取消测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/harness-cancellation-barrier.test.ts) 和 [所有权测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/harness-ownership.test.ts) 是 ETSC 插件卸载的参考。

### PTC 需要第二层重放

工具结果和 JavaScript 观察到的交付顺序需要分别记录。两个并发调用 A、B 中，B 先返回时，`Promise.race` 可能只走 B 对应的分支。恢复时若按调用顺序交给脚本，即使 A 和 B 都只执行一次，脚本也可能走向另一条路径。

[Code Mode](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/codemode/codemode.ts#L7-L42) 固定时间和随机性，记录 VM 指纹、版本以及已经放出的调用数量。[交付路径](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/src/codemode/codemode.ts#L1274-L1314) 先提交 journal，再通知 VM。重放前缀期间会核对调用，拒绝偏离路径的新调用。嵌套工具按键重新关联，执行中的子调用仍遵守自己的恢复策略。[顺序和分歧测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/codemode.test.ts#L222-L350) 覆盖了这一点。

实际运行了 [SQLite 三进程测试](https://github.com/earendil-works/pi/blob/48ea5afad39f2386efe8381078c36debc27df697/packages/durable/test/codemode-park-kill.test.ts#L55-L85)。第一个进程在脚本挂起后被 SIGKILL，第二个在唤醒重放时被 SIGKILL，第三个完成脚本。测试分别核对 p、a、b 各执行一次。该结论仅适用于测试覆盖的中断位置，不能推导出任意 Shell 命令都只会执行一次。

## 3. Effect Workflow 重新执行哪些代码

1. **工作流身份。** [Workflow.make](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/Workflow.ts#L344-L396) 用 tag 和调用方提供的 idempotencyKey 派生 executionId。同一个目标的新版本、用户明确重做的操作应有新的业务标识。把整段提示词作为唯一键会错误合并两次独立请求。
2. **注册和退出。** [toLayer](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/Workflow.ts#L419-L429) 向 [WorkflowEngine 服务](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/WorkflowEngine.ts#L41-L70) 注册 handler，注册依赖 Scope。内存引擎只在进程内保留状态。[SingleRunner](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/SingleRunner.ts#L1-L62) 允许单机部署，runnerStorage 设置为 memory 时，消息和回复依旧需要 SQL。单机实验无需多节点。
3. **结果寻址。** [ClusterWorkflowEngine](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L760-L810) 向该 execution 对应的实体提交 Activity 请求，[主键](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L1057) 由名称与 attempt 拼接。已记录的结果可以按键返回，未完成或挂起的 Activity 有重新执行路径。[内存实现](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/WorkflowEngine.ts#L929-L959) 也按这三个维度查询。工具参数、调用序号和代码行号不会自动加入主键。
4. **外部等待。** [DurableDeferred.await](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/DurableDeferred.ts#L156-L190) 查不到完成记录时挂起。唤醒时 [resume](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L300-L323) 按旧回复 ID 有条件地重置运行请求并轮询。由失败导致的挂起需要显式恢复。等待标识包含工作流名、executionId 和等待点名，应用还要校验审批者及资源范围。[DurableClock](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/DurableClock.ts#L112-L141) 对短等待有内存路径，业务截止时间应单独持久化。
5. **重试与中断。** [Activity.retry](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/Activity.ts#L220-L284) 改变 attempt，外部幂等键是否随之变化是独立选择。用户取消与关闭宿主需分开处理。Cluster 在重放中发现已有中断时会阻止启动新的常规 Activity。[补偿](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/workflow/Workflow.ts#L949-L984) 依赖显式注册的顶层清理逻辑，无法自动逆转 Shell 或网络操作。
6. **插件升级。** [Cluster 注册逻辑](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L448-L456) 按 tag 管理定义，[重复定义会告警](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L678-L691)。启动旧任务前需确认定义版本和结果 Schema 仍可读。不可将同名重新注册等同于任务迁移。

### 事务覆盖到哪里

[ClusterSchema.WithTransaction](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterSchema.ts#L59-L88) 默认为 false。Activity 的注解会被传到 [Cluster 请求](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/ClusterWorkflowEngine.ts#L945-L970)，由 [entityManager](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/src/cluster/internal/entityManager.ts#L864-L886) 进入消息存储提供的事务。对支持事务的存储，使用相同 SQL 客户端和事务上下文的业务写入，才有机会与成功回复一起提交。不能推广到第二个数据库连接、JSONL、文件系统、模型供应商或容器进程。

## 4. 本机实验结果

环境为 Bun 1.5.0、Node 25.6.1、Vitest 4.1.12、Effect 与 Bun SQLite 驱动 4.1.4。测试在仓库外的临时目录执行，未调用付费模型。数据用于确认行为，不能据此比较性能。

| 场景                                                   | 实际观察                                                         | 对 ETSC 的含义                                        |
| ------------------------------------------------------ | ---------------------------------------------------------------- | ----------------------------------------------------- |
| 同次执行里用同名 Activity 顺序模拟读取 A、B            | 只执行 A，返回 AA                                                | 同一 attempt 下不能用工具名代表一次调用               |
| 改用 read/1、read/2，挂起后换进程批准                  | 返回 AB。handler 进入两次，两个 read 各运行一次                  | 每次调用要有稳定且唯一的身份，普通 handler 代码会重跑 |
| 在 Activity 里插入 SQL、追加文件，然后在返回前直接退出 | 新进程仅登记 handler 并 poll，原任务恢复。SQL 两行，文件追加两次 | 重启后允许执行新操作的判断要放在副作用之前            |
| 同一场景开启 WithTransaction                           | SQL 仅保留恢复进程的一行，文件仍追加两次                         | 用事务保护同库记录，外部操作还要单独核对              |

四个场景各用全新数据库重复三轮，逐行日志一致。崩溃用 `process.exit(73)`，没有执行正常 Scope 清理。文件追加是独立的可计数副作用，未尝试真实工作区编辑。审批场景只验证等待和恢复，未覆盖 ETSC 的完整鉴权流程。

**实际运行的回归用例**

- Pi 共 25 个文件，535 项通过。涵盖输入接纳、提交、工具与模型恢复、Gate、嵌套任务、取消、扩展阻塞、Code Mode 重放及进程终止。使用固定源码和同版本依赖，Vitest 直接加载 durable 源文件。
- Effect 共 4 个文件，132 项通过。运行 [Workflow](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/test/workflow/Workflow.test.ts)、[WorkflowEngine](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/test/workflow/WorkflowEngine.test.ts)、[DurableQueue](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/test/workflow/DurableQueue.test.ts) 与 [ClusterWorkflowEngine](https://github.com/Effect-TS/effect/blob/289a53f7b1fc40049219c6e69022db2fb859c356/packages/effect/test/cluster/ClusterWorkflowEngine.test.ts)。为上游测试引用的内部模块配置了 Vitest 路径映射。这组上游测试与本文单独运行的真实 SQLite 探针分开计算。
- ETSC 共 6 个文件，45 项通过。命令为 `bun --no-env-file test test/agent/{agent-loop,inbox,long-task-recovery,permissions,session-persistence,session}.test.ts`。覆盖现有行为，未把 Workflow 接进 ETSC。

## 5. 对 ETSC 的具体取舍

### 已有能力和缺口

当前 [Inbox](../packages/agent-runtime/src/Inbox.ts#L31-L51) 使用 Ref 和 Queue。[Driver](../packages/agent-runtime/src/AgentLoopDriver.ts#L109-L170) 在进程内协调提交和领取。若宿主已回复“收到”，但尚未写入 Session 就退出，该输入不能靠重放 Session 找回来。

[AgentLoop](../packages/agent-runtime/src/AgentLoop.ts#L219-L264) 已在调度前写 queued，在工具启动前写 started，并在执行后记录结果。[Tools](../packages/agent-runtime/src/Tools.ts#L77-L84) 会在审批前后和 started 之后重新校验。[Session 恢复](../packages/agent-runtime/src/Session.ts#L431-L470) 把尚未启动和结果未知分开，并给原 Turn 补上 interrupted。现有测试已经覆盖 [这两种恢复结论](../test/agent/session-persistence.test.ts#L332-L382)。

与 Pi 的关键差异是，ETSC 可以在流式生成中看到工具调用就开始工作，完整 [Assistant 消息](../packages/agent-runtime/src/AgentLoop.ts#L338-L359) 可能更晚提交。因此不能仅凭最后一条 Assistant 消息推断工具是否执行。恢复要检查原调用的独立记录。

### 推荐的所有权

| 组件                      | 独占的事实或决定                                            |
| ------------------------- | ----------------------------------------------------------- |
| Goal 插件                 | 目标版本、自动续行授权、累计预算、进展与完成证据            |
| Workflow 插件             | 哪次执行等待什么事件、何时唤醒、哪次操作已有编排结果        |
| ETSC Driver 与 Session    | 输入是否已接纳、实际 Turn、工具调用记录、历史分支和模型用量 |
| Permission 与 Environment | 当前绑定可用性、审批范围、操作状态和外部结果核对            |
| PTC                       | 程序版本、调用键、交付顺序、虚拟时钟、路径偏离检测          |

沿用 [单 Driver 决策](adr/0004-one-agent-loop-driver.md)。首版只需要一个可选 Workflow 引擎提供者与一个 Goal 集成插件。前者在 [插件激活 Scope](NATIVE-PLUGIN-GUIDE.md#让-scope-管理资源) 内持有引擎资源，后者注册带版本的 Goal handler。测试使用内存引擎，有跨进程恢复要求的 Profile 使用 SingleRunner 与持久 SQL。无需先建立多节点集群，也无需预先抽象第二套通用调度器。

### 候选验证场景

选一个需要人工批准后才修改一个临时文件的两轮任务。先验证下面的交接协议，再决定是否扩大持久化粒度。

1. 在提交前持久化执行请求，分配稳定的 operationId。建议由目标版本、Session 历史段和轮次确定，同一轮失败重试复用它。每个工具调用再加入 Step 和 callId，嵌套调用加入父调用 ID 和子键。相同键对应不同参数或绑定时阻塞并报告冲突。
2. Driver 在持久化接纳时写入 operationId 与 Turn ID 的关联。重复投递返回原接纳记录。Workflow 只保存结果引用，Session 保持消息与实际用量的权威来源。这个持久化接纳接口目前尚缺。
3. 宿主恢复时先核对执行状态。已完成就补回结果引用。确认从未接纳才允许重投。已启动但结果未知时查询外部状态或请求人工确认，禁止盲目再次调用 `agent.send()`。
4. 目标可恢复与自动执行授权分开。首版重启默认解除自动续行授权，在每次可能产生副作用前校验当前授权、审批、预算、历史段和 Environment 绑定。Workflow 重放可能由引擎主动触发，不能只在 UI 的“继续”按钮检查。
5. 第一阶段把人工等待放在两轮之间。要在工具内部跨进程等待，必须先让 Driver 能持久化待审批调用，退出当前调用栈后再从对应阶段恢复。把进程内 Deferred 换成 DurableDeferred 并不能保存整个 Turn。
6. 插件卸载清理当前执行资源，用户取消则单独记录终态。对旧任务缺失定义、工具实现改变、Session 回退、环境已撤销的情况，拒绝静默续跑。

**验收条件**是在接纳前后、工具启动前后、外部写入后但结果落盘前、Session 已完成但 Workflow 未确认时分别终止宿主。重启后不得丢失已确认的输入、重复扣减已记录的预算、重复提交已确认的写入或复用已失效的授权。无法核对的操作允许停在“结果未知”。全部通过后再考虑 Turn 内恢复和 PTC 日志。

**尚未验证**的部分包括 ETSC 实际插件卸载和重新注册、跨存储协调、长期日志体积、真实模型重复计费、多个 Runner 交接和 Docker 断连。现有证据足以支持先验证可选 Workflow 集成，尚不足以承诺通用的精确一次执行。

## 附录 · 复现 SQLite 实验

在独立空目录中将下面的 TypeScript 保存为 `experiment.ts`，再执行命令。每次复测使用新目录，避免读取上一次保留的完成记录。第二个进程在恢复崩溃任务时只轮询，不再次调用 execute。等待点实验另行显式发送批准信号。

```sh
printf '{"private":true,"type":"module"}\n' > package.json
bun add --ignore-scripts effect@4.1.4 @effect/sql-sqlite-bun@4.1.4
set -eu
for id in same unique; do
  bun --no-env-file experiment.ts "$id" start
  bun --no-env-file experiment.ts "$id" approve
done
for id in plain tx; do
  code=0
  bun --no-env-file experiment.ts "$id" crash || code=$?
  test "$code" -eq 73
  bun --no-env-file experiment.ts "$id" recover
done
cat same.log unique.log plain.log tx.log
```

```ts
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { Effect, Layer, Option, Schema } from "effect"
import { ClusterSchema, ClusterWorkflowEngine, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import { SqlClient } from "effect/sql"
import { Activity, DurableDeferred, Workflow } from "effect/workflow"
import { appendFileSync } from "node:fs"

const [id, mode] = Bun.argv.slice(2)
const db = SqliteClient.layer({ filename: id + ".db" })
const runner = SingleRunner.layer({
  runnerStorage: "memory",
  shardingConfig: { shardsPerGroup: 1, entityMessagePollInterval: "150 millis" }
}).pipe(Layer.provide([db, Digest.layerWebCrypto]))
const engine = ClusterWorkflowEngine.layer.pipe(Layer.provide(runner))
const job = Workflow.make("ResearchV1", {
  payload: { id: Schema.String },
  success: Schema.String,
  idempotencyKey: (input) => input.id
})
const gate = DurableDeferred.make("review", { success: Schema.String })
const trace = (event: string) => appendFileSync(id + ".log", mode + " " + event + "\n")
const handler = job.toLayer(() =>
  Effect.gen(function*() {
    trace("handler")
    const read = (name: string, path: string) =>
      Activity.make({
        name,
        success: Schema.String,
        execute: Effect.sync(() => {
          trace("read " + path)
          return path
        })
      })
    const a = yield* read("read/1", "A")
    const b = yield* read(id === "same" ? "read/1" : "read/2", "B")
    trace("values " + a + b)
    if (id === "same" || id === "unique") return yield* DurableDeferred.await(gate)
    const edit = Activity.make({
      name: "edit/1",
      success: Schema.String,
      execute: Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO sample (info) VALUES (${mode})`
        trace("file-edit")
        if (mode === "crash") process.exit(73)
        return "ok"
      })
    })
    return yield* (id === "tx" ? edit.annotate(ClusterSchema.WithTransaction, true) : edit)
  })
)
const live = handler.pipe(Layer.provideMerge(engine), Layer.provideMerge(db))
const main = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS sample(info TEXT)`
  const executionId = yield* job.executionId({ id })
  if (mode === "approve") {
    const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: job, executionId })
    yield* DurableDeferred.succeed(gate, { token, value: "approved" })
  } else if (mode !== "recover") {
    yield* job.execute({ id }, { discard: true })
  }
  for (let i = 0; i < 120; i++) {
    const result = yield* job.poll(executionId)
    if (Option.isSome(result) && result.value._tag === (mode === "start" ? "Suspended" : "Complete")) {
      trace(JSON.stringify(result.value))
      trace(JSON.stringify(yield* sql`SELECT * FROM sample`))
      return
    }
    yield* Effect.sleep("100 millis")
  }
  return yield* Effect.die("timeout")
})
await Effect.runPromise(Effect.provide(main, live))
```
