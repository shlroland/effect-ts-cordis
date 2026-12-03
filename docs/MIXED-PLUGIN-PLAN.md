# 在同一个宿主运行 DSH 和 Effect 插件

新应用用一份 `profile.toml` 启动，在同一份插件列表里声明 npm 发布的 DSH 插件和本地 Effect 插件。已有 DSH 应用通过显式的 `boot({ profileDir, format: "dsh" })` 继续使用 `cordis.yml`、bundle 补丁和 `cordis.patch.yml`。配置格式在启动时选定。两种读取器都把条目交给 `loadProfile()`。[当前 boot 入口](../packages/app-boot/src/index.ts) · [DSH 配置读取](../packages/loader/src/Manifest.ts) · [挂载入口](../packages/loader/src/Load.ts)

同一个应用挂载一次 `@etsc/agent-runtime`，由它提供 `Tools`。混跑时挂载用 `dshToolsPlugin(...)` 创建的 Cordis 适配组件，用它提供 `ctx.tools`。Effect 工具用 `Tools.register()` 注册 Standard Schema，DSH 工具继续用 `ctx.tools.register()` 注册 `defineTool()` 生成的定义。两条注册路径写入 `Tools` 的同一份表。混跑配置同时提供 DSH `systemPrompt` 及其依赖和 DSH 工具执行器。[Effect Tools](../packages/agent-runtime/src/Tools.ts) · [DSH 适配入口](../packages/agent-runtime/src/DshTools.ts)

## 运行混跑示例

```sh
bun install --frozen-lockfile
bun run examples/mixed-runtime/Run.ts
```

示例锁定 DSH npm 包 `0.2.3-alpha.2`。它用 TOML 和 DSH YAML 各启动一次，在 YAML 路径用 `cordis.patch.yml` 加入 Effect 插件。两次都会查询共享工具表、执行 `load_workspace_dependencies` 和 `uppercase`，并检查卸载后剩余工具仍可调用。Loader 从命名导出的 `apply` 模块读取 `inject` 和 `Config`，条目可以省略包已经声明的依赖。[双格式入口](../examples/mixed-runtime/Run.ts) · [模块解析](../packages/loader/src/PluginModule.ts)

## 会话和投影

混跑 profile 用 DSH `SessionStore` 持有会话和事件日志。`dshSessionsPlugin(...)` 提供 Effect `Sessions.open`、`get`、`list`，并委托同一个 store。DSH 插件继续通过 `ctx.sessions` 管理这些会话。`Session.records` 读取完整日志，`Session.history` 提供面向 Effect 的文本和事件视图。通过 `append` 写入的用户消息使用 DSH 原生的 `user/message`。缺少 DSH 模型和轮次元数据的原生事件作为 `plugin:etsc/session-event` 写入同一本日志。[会话适配](../packages/agent-runtime/src/DshSessions.ts)

示例断言 Effect 和 Cordis 能按同一 ID 查找会话，并用同一个 `sessionProjections` 服务计数两边写入的消息。Cordis 插件卸载时，它创建的会话也会从 Effect 查询中消失。完整 DSH `base` profile 的依赖组合仍待验证。
