# 在同一个宿主运行 DSH 和 Effect 插件

新应用用一份 `profile.toml` 启动，在同一份插件列表里声明 npm 发布的 DSH 插件和本地 Effect 插件。已有 DSH 应用通过显式的 `boot({ profileDir, format: "dsh" })` 继续使用 `cordis.yml`、bundle 补丁和 `cordis.patch.yml`。配置格式在启动时选定。两种读取器都把条目交给 `loadProfile()`。[当前 boot 入口](../packages/app-boot/src/index.ts) · [DSH 配置读取](../packages/loader/src/Manifest.ts) · [挂载入口](../packages/loader/src/Load.ts)

纯 Effect 应用用 `toolsPlugin()` 提供 `Tools`。混跑时挂载一次 `toolsPlugin(dshOptions)`，同时提供 Effect `Tools` 和 Cordis `ctx.tools`。Effect 工具用 `Tools.register()` 注册 Standard Schema，DSH 工具继续用 `ctx.tools.register()` 注册 `defineTool()` 生成的定义。两条注册路径写入同一份表。混跑配置同时提供 DSH `systemPrompt` 及其依赖，并挂载 `dsh-tool-registry-native` 作为 DSH 侧的根注册表。[Tools 插件](../packages/agent-runtime/src/Tools.ts) · [混跑入口](../examples/mixed-runtime/Tools.ts)

## 原生 Tools 和 AgentLoop

混跑模式用 `cordisTools` 发布 `ctx.tools`、接入 DSH `systemPrompt` 并复用 DSH 工具调用流水线。这些接法是为了让原版 DSH 插件沿用已有接口。两边使用 `Tools.ts` 的同一张注册表。作用域继承、同名覆盖、`allow` / `deny` 和每步工具集解析也由该注册表处理。Cordis 适配器把共享表中当前作用域可见的工具提供给 DSH 根注册表，并在派发时校验模型步骤声明的工具身份。注册方卸载时清理自己注册的工具。纯 Effect 模式提供 `register`、`list`、`execute`，用 Standard Schema 校验参数后运行工具 handler。[原生 Tools](../packages/agent-runtime/src/Tools.ts) · [Cordis Tools 适配](../packages/agent-runtime/src/compat/CordisTools.ts)

后续实现原生能力时，以 DSH 固定提交 `22a53e17` 为行为对照。先看 DSH 如何从工具注册走到模型请求和执行，再用 Effect 接口表达原生侧需要的行为。重点对照注册和卸载、scope 继承与覆盖、`allow` / `deny`、步骤声明校验、调用前检查和结果回填。DSH 插件继续通过兼容入口使用这些能力。[DSH Tools](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/tools/src/index.ts) · [DSH 执行流水线](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/tools/src/pipeline.ts) · [DSH AgentLoop](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/agent-loop/src/index.ts)

1. 第一版 `AgentLoop.runTurn` 接收一个 `Session` 和用户消息，每步从会话日志重建对话，组装系统提示并向模型提供工具描述。工具调用串行执行，结果按调用 ID 写回会话，供下一步和后续轮次使用。`maxSteps` 默认不限步数，可显式设置正安全整数。[原生 AgentLoop](../packages/agent-runtime/src/AgentLoop.ts) · [轮次测试](../test/agent/agent-loop.test.ts)
2. 子 agent 需要不同的工具权限时，给原生侧增加按 agent 解析的工具集。模型请求和执行查询使用同一份已解析工具集。对标 DSH 验证工具继承、限制、生效条件和卸载后的可见性。[共享工具集解析](../packages/agent-runtime/src/Tools.ts#L143)
3. ETSC 发起的工具调用通过 `etsc/tools/pre-execute` 等待审批。审批插件用 `Events.as<ToolEvents>()` 在自己的 Scope 注册监听器，成功继续，返回 `ToolError` 拒绝当次调用。模型调用会传入 Session ID、Turn ID、step 和 call ID。混跑时，ETSC 在 DSH 的前置策略和 guard 放行、流水线进入工具定义时调用共享钩子。原版 DSH AgentLoop 经 `ctx.tools` 执行时使用 DSH 自己的策略入口。[共享钩子](../packages/agent-runtime/src/Tools.ts) · [DSH 适配](../packages/agent-runtime/src/compat/CordisTools.ts) · [审批测试](../test/agent/tool-approval.test.ts)

AgentLoop 或工具调用流水线负责批量调用的并行度、失败后的继续策略和结果回填顺序。Session 管会话生命周期和记录。不另写 Pi、OpenCode 或 Codex 循环。四家差异和要合成的目标形状见 [AgentLoop 取舍](AGENT-LOOP.md)。

纯 Effect 的 `@etsc/agent-runtime` profile 条目会提供 `Llm` 和 `SystemPrompt`。模型插件用 `Llm.registerProvider` 登记一个按模型名返回 Effect `LanguageModel` 的适配器。`Llm.generate` 接收显式的 provider、model、对话和工具描述，返回包含工具调用 ID 的模型响应。Prompt 的基础文本来自 profile 的 `config.systemPrompt`，其他插件可按顺序贡献段落。模型适配器和段落都随注册方卸载。[原生 Llm](../packages/agent-runtime/src/Llm.ts) · [原生 SystemPrompt](../packages/agent-runtime/src/SystemPrompt.ts) · [挂载和调用测试](../test/agent/llm.test.ts)

用固定提交的 DSH 源码重跑混跑对照。该脚本验证原版宿主和 Effect 宿主的工具注册、调用和卸载。[对照脚本](../test/compat/dsh/smoke.ts)

```sh
bun test/compat/dsh/smoke.ts ~/.x-repo/github.com/deepseek-ai/deepseek-harness
```

## 运行混跑示例

```sh
bun install --frozen-lockfile
bun run examples/mixed-runtime/Run.ts
```

示例锁定 DSH npm 包 `0.3.0-rc.4`。它用 TOML 和 DSH YAML 各启动一次，在 YAML 路径用 `cordis.patch.yml` 加入 Effect 插件。两次都会查询共享工具表、执行 `load_workspace_dependencies` 和 `uppercase`，并检查卸载后剩余工具仍可调用。Loader 从命名导出的 `apply` 模块读取 `inject` 和 `Config`，条目可以省略包已经声明的依赖。[双格式入口](../examples/mixed-runtime/Run.ts) · [模块解析](../packages/loader/src/PluginModule.ts)

## 会话和投影

纯 Effect 应用将原生 SessionManager 与一个 `SessionPersistence` 后端一起挂载。混跑 profile 调用 `sessionManagerPlugin(dshOptions)`，由 `compat/CordisSessions.ts` 让 Effect 的 `SessionManager.create`、`get`、`list` 使用 DSH `SessionStore`，DSH 插件继续通过 `ctx.sessions` 管理同一批会话。`Session.records` 读取完整日志，`Session.history` 提供面向 Effect 的文本和事件视图。通过 `append` 写入的用户消息使用 DSH 原生的 `user/message`。缺少 DSH 模型和轮次元数据的原生事件作为 `plugin:etsc/session-event` 写入同一本日志。[原生 Session](../packages/agent-runtime/src/Session.ts) · [Cordis Session 适配](../packages/agent-runtime/src/compat/CordisSessions.ts)

示例断言 Effect 和 Cordis 能按同一 ID 查找会话，并通过投影句柄和 `sessionData` 的只读视图核对两边写入的消息数。新建和分叉会话都绑定当前的 `sessionData` 实例，卸载该服务时一并撤销混合 SessionManager 和它创建的会话。Cordis 插件卸载时，它创建的会话也会从 Effect 查询中消失。完整 DSH `base` profile 的依赖组合仍待验证。

混跑插件通过 `DshSessionsOptions.prepareFork` 接入 DSH 的 `buildForkSeed()` 和 `SessionStore.prepare()`。`session.forkBefore(turnStartSeq)` 从最近一个已结算轮次之前的日志创建新会话。分叉和 `SessionManager.create` 共用进入、发布和释放会话的逻辑。混跑示例验证同一份分叉日志能被两边读取，下一次 ETSC 模型请求排除被撤销轮次的输入、回复和工具记录。[分叉适配](../examples/mixed-runtime/runtime/Sessions.ts) · [历史行为](AGENT-LOOP.md#session-历史段与投影)

### 原生 Session 对标目标

原生 `Session` 后续以 DSH 固定提交 `22a53e17` 为基准对齐会话行为，用 Effect 接口实现。当前混跑通过委托 DSH `SessionStore` 获得共享会话和日志，这是给原版插件的兼容接法。以下能力也要在纯 Effect 模式下提供。[DSH SessionStore](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/session-store/src/index.ts)

- **会话生命周期**。对照会话标识和创建元数据、会话何时可查询、创建失败时如何撤销，以及释放时如何停止事件发布并移除会话。
- **有序事件日志与投影**。对照结构化事件、追加校验、序号、稳定快照和事件订阅。从同一份日志派生结构化对话历史，并支持会话投影。[DSH 事件类型](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/session/src/types.ts) · [DSH 会话投影](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/session/session-projection/src/index.ts)
- **重放、恢复与分叉**。对照如何从已有日志恢复会话，以及如何在指定事件边界分叉并保留父会话关系。持久化由独立插件接入，会话提供日志和恢复所需的元数据。[DSH 持久化接口](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/session/session-persistence/src/index.ts)

Session 管会话生命周期、事件记录及其派生视图。消息进入下一步还是下一轮、何时唤醒执行，由 AgentLoop 决定。[DSH Agent 消息入口](https://github.com/deepseek-ai/deepseek-harness/blob/22a53e17f6b4c38096bfa655da76c46f2f9887b3/packages/core/agent-loop/src/agent.ts#L168)
