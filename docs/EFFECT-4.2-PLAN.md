# Effect 4.2 在 ETSC 中的应用评估

2026-12-20 · 基线为 Effect 4.2.1。依赖已升级，以下五项均待讨论，尚未排期。建议先看运行时诊断，其余各项可独立评估。每项讨论后在本页记录结论和依据，确定要做的再纳入[原生 Agent 特性清单](AGENT-FEATURE-PLAN.md)。

升级范围、测试超时与复跑结果见[依赖升级记录](DEPENDENCY-UPGRADES.md)。以下评估独立于依赖升级，接入新能力前再逐项决定。

## 1. 插件卸载和 Agent 回合卡在哪里？

**已有证据。** 本地实验复用了[依赖卸载测试](../test/engine/registry-owner-drain.test.ts)的场景。让消费者延迟完成卸载，`FiberDiagnostics.snapshot` 能看到两个阻塞的 Fiber，其中一个直接等待消费者的 `unloaded`。完成卸载并调用 `settle` 后，观测范围内剩余 0 个 Fiber。实验尚未接入 ETSC。

**待决定。** 先提供测试失败时的诊断，还是也允许宿主按需读取？一个 Instance 可拥有多个 Fiber，需要明确如何关联插件名、Instance ID 和回合 ID。长时间无事件只能提示排查，正常等待审批也可能很安静。

**最小验证。** 用实验性的 `Supervisor` 和 `FiberDiagnostics` 分别观察热重载、消费者清理和[回合取消](../packages/agent-runtime/src/AgentLoopDriver.ts)。检查能否定位等待对象、识别未被等待的后台异常，并确认释放后无残留任务。关闭诊断时不改变现有生命周期。

## 2. Agent Host RPC 断开后，谁负责取消任务？

[宿主与 RPC 调研](AGENT-HOST-RPC.md)基于 4.1.4。4.2 的 `RpcServer.layerProtocolStdio()` 和 `makeProtocolStdio()` 改为函数。标准输入关闭后默认等待在途请求完成，也可用 `onStdinEnd: "interrupt"` 中断请求。

**待决定。** 区分连接、RPC 请求和 Agent 回合的所有权。一次性命令退出时是否取消它提交的回合？长驻宿主如何释放断开的订阅，同时保留可重连的任务？

**最小验证。** 在输出中和等待审批时分别断开客户端。检查一次性命令能退出并释放子进程，长驻任务重连后快照和事件不重复，失效的审批回复不能触发工具。对照[现有连接语义](adr/0007-headless-connections.md)。

## 3. 工具结果如何分别交给模型和宿主？

[Llm](../packages/agent-runtime/src/Llm.ts) 将工具执行交给 ETSC。现有[工具结果裁剪](TOOL-RESULT-PRUNING-PLAN.md)会为后续请求生成预览，保留 Session 原始记录。Effect 新增的 `Toolkit.HandlerContext.modelOutput` 需要显式接入工具处理流程。

**待决定。** 工具能否提供面向模型的结构化结果，再由上下文预算决定是否裁剪？先检查与现有预览逻辑的重叠，避免同一结果被连续裁剪。

**最小验证。** 用一份长日志对照模型请求、Headless 事件和 JSONL 重放。核对模型仍能找到关键错误与原始日志，宿主和持久化记录保持一致，小结果不变，恢复会话不重复执行工具。

**另议 MCP 补充输入。** [MCP 工具](MCP-TOOLS-PLAN.md)目前使用独立 SDK 客户端。对照 `McpSchema.InputRequired` 评估协议支持，分别验证补充参数、拒绝、取消和恢复。补充参数后仍须按最终参数检查权限。

## 4. Environment 如何表达子进程退出原因？

[Local](../packages/environment/src/Local.ts) 目前传递 `exitCode`。[ShellRunner](../packages/workspace-tools/src/shell/ShellRunner.ts) 另行判断超时。新版 `ChildProcessHandle.exitStatus` 能区分进程自行退出和收到信号终止。

**待决定。** 是否为 [Environment](ENVIRONMENT-PLAN.md) 增加可选的退出状态，同时保留旧驱动的退出码？取消和超时由发起方记录，仅凭终止信号无法判断是谁发起的。

**最小验证。** 对照正常退出、非零退出、外部信号、用户取消和超时。检查子进程清理、输出收尾以及旧驱动兼容性，后端缺少信号信息时保留未知状态。

## 5. Effect UI 能否让浏览器和终端共用交互逻辑？

**定位。** `effect/ui` 是采用 Elm 架构的实验性前端框架。以审批界面为例，`Model` 保存界面状态，`init` 初始化，`update` 根据消息生成新状态和命令，`view` 根据状态渲染。运行时执行命令并管理订阅，将结果作为消息送回界面。

**成熟度判断（2026-12-20）。** [官方介绍](https://ui.effect.website/)标为公开预览。已提供路由、查询缓存、服务端渲染、组件测试和开发工具。[4.2 发布说明](https://effect.website/blog/releases/effect/42)明确提到次版本可能改变 API，4.2.1 仍在修复订阅释放、焦点管理和页面水合问题。适合验证交互设计，暂不让核心包或公开宿主接口依赖 UI 类型。

**候选接法。** 从 [Headless](HEADLESS-PLAN.md) 快照初始化界面，用订阅把事件转换为消息，由命令发起审批答复和回合取消。若后续启动原型，先测一个审批面板或只读运行时诊断器。决定正式采用前，核对跨宿主可复用的代码、键盘交互、订阅清理及一次版本升级所需的改动。

**待决定。** 评估浏览器端 `effect/ui/html` 与终端 `@effect/ui-opentui` 能共享多少状态转换逻辑。Agent、Session 和审批的真实状态仍由宿主管理。沿用现有计划，TUI 和 GUI 暂缓，文档站保持现状。

**最小验证。** 先用[长驻宿主示例](../examples/agent-headless/LongLived.ts)的事件离线回放“收到审批 → 用户答复 → 工具完成”和“断线 → 重连 → 审批已失效”。验证纯 `update` 的状态与命令序列，再分别接入两个视图。检查不会重复提交审批，卸载视图会释放订阅，关闭窗口后长驻任务仍可继续。

## 另存备选

路径过滤可单独对照 `PathFilter` 和[工作区指令规则](../packages/workspace-tools/src/workspace/InstructionRules.ts)，先核对花括号、隐藏文件和排除规则的匹配结果，再决定是否替换。

上游依据见 [Effect 4.2 发布说明](https://effect.website/blog/releases/effect/42)、[4.2.1 更新记录](https://github.com/Effect-TS/effect/releases/tag/effect@4.2.1)和 [Effect UI 组件指南](https://github.com/Effect-TS/effect/blob/effect%404.2.1/ai-docs/src/90_ui/01_basics/LLMS.md)。
