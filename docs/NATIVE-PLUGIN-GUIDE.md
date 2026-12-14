# 编写原生插件

仓库内的新插件用 `Plugin` 声明服务和依赖，由应用入口用 `App.launch` 启动。以下命令在仓库根目录运行。

```sh
bun examples/plugin-gen-demo.ts
bun examples/native-plugin-lifecycle.ts
bun examples/mixed-plugin-demo.ts
```

## 声明服务和依赖

在 Bun 应用里，可以选择[自动推导插件依赖](../packages/bun-plugin/README.md)。启用预加载后，从 `@etsc/bun-plugin/auto` 导入 `Plugin`，在 `Plugin.effect(Bot, setup)` 的正文中直接写 `yield* Database`。发布时用同一个插件构建 JavaScript 入口。以下示例使用无需转换的 core API。

1. 用 `Plugin.service(name)<T>()` 定义服务标识和接口。提供者和消费者从同一个模块导入标识。
2. 用 `Plugin.effect(Bot, [Database], setup)` 提供服务。数组声明运行时要等待的服务。在 `setup` 中直接用 `yield* Database` 读取服务，并返回 `Bot` 的实现。只有初始化行为的插件用 `Plugin.gen`。
3. 在应用入口用 `BotLive.pipe(Plugin.provide(DatabaseLive))` 接入提供者。启动之后用 `registry.get(Bot)` 取得服务，再用 `yield* bot.ping()` 执行查询。基础示例用 Bun 的内存 SQLite，输出 `pong` 并验证 Scope 关闭后连接无法继续查询。[服务与插件实现](../examples/NativePlugins.ts) · [启动示例](../examples/plugin-gen-demo.ts)

依赖都来自插件服务时，用数组声明，TypeScript 会检查正文使用的服务是否都已列出。正文还需要宿主提供的 `Events`、`ServiceConfig` 或 `Scope` 时，先用 `Plugin.effect` 或 `Plugin.gen` 定义单节点图，再用 `.pipe(Plugin.requires(Database))` 声明运行时要等待的插件服务。调用 `Plugin.provide` 或 `Plugin.mergeAll` 前先声明等待依赖。管道中的 `Plugin.requires` 只追加等待清单，漏列检查由数组形式提供。[监听插件示例](../examples/native-plugin-lifecycle.ts#L28-L42)

## 让 Scope 管理资源

在插件的初始化 Effect 中用 `Effect.acquireRelease` 获取和释放资源，或用 `Effect.addFinalizer` 注册清理。实例卸载时会关闭本轮激活的 Scope。依赖撤回后，消费者先完成清理，再释放提供者的资源。需要该依赖的实例会等待它重新可用。[实例监督循环](../packages/core/src/engine/Instance/internal/supervise.ts)

在 `Effect.scoped` 内调用 `App.launch`。它等待图里的插件进入 `Active`，并返回该应用的 Registry。Scope 关闭时应用释放挂载树。启动失败时，检查 `ChildFailed` 或 `LaunchTimeout`。管理动态挂载时，可通过 Instance 的 `status` 和 `waitReason` 查看状态与缺失依赖。[启动 API](../packages/core/src/runtime/internal/launch.ts)

## 在同一宿主中挂载两个 realm

1. 用 `MountSettings.isolate` 为 `Database` 和 `Bot` 选择 realm。用 `MountSettings.intercept` 给各 realm 的监听插件提供标签，用 `ServiceConfig.ServiceConfig` 读取并用 Schema 校验。
2. 用 `Instance.use` 挂载两套插件。两套插件共用宿主的 Registry、事件总线和父实例，各自通过 `settings` 传入挂载设置。监听插件通过 `Plugin.requires(Bot)` 等待 Bot，并从 Effect 环境读取配置和事件服务。
3. 用 `events.parallel` 派发带 realm 的类型化事件并等待处理完成。卸载 East 的 Database 后，East 的 Bot 和监听插件进入 `Pending`，West 仍然响应。重新挂载 East 的 Database 后，East 对下一条事件只响应一次。[双 realm 示例](../examples/native-plugin-lifecycle.ts)

## 挂载现有 Cordis 插件

在宿主入口调用 `Context.from(launched)`，再用 `ctx.plugin` 挂载 Cordis 插件。按相同的服务键和服务接口接入 Registry。示例里的 Cordis 插件提供 Database，原生 Bot 通过 `yield* Database` 使用它。Cordis 消费者通过 `ctx.inject` 等待原生插件提供的查询结果。替换 Cordis Database 后，消费者会显示新结果。[混合宿主示例](../examples/mixed-plugin-demo.ts) · [混合宿主测试](../test/bridge/gold-path.test.ts)

## 用 TOML 组合原生插件

运行 `bun examples/profile-demo.ts --toml`。示例从 `profile.toml` 选择 `profile-base`，读取 bundle 的插件条目，覆盖存储配置，再调用存储服务。 [Profile 示例](../examples/profile/profile.toml) · [Bundle 示例](../examples/profile/bundles/profile-base/bundle.toml)

- 在 `profile.toml` 的 `bundles` 列出要加载的 bundle 包名。Loader 按列表顺序读每个包根目录下的 `bundle.toml`，最后应用 profile 自己的条目。
- 在 `[[plugins]]` 中声明唯一的 `id` 和插件包名 `name`。可用 `config` 传入 JSON 兼容的 TOML 表，用 `disabled` 启停条目，用 `inject` 列出要等待的服务名。
- 在 `[[overrides]]` 中按 `id` 覆盖已声明的条目。`config` 替换整个配置表，`disabled` 单独覆盖启停状态。同一文件先应用 `[[plugins]]`，再应用 `[[overrides]]`。

宿主用 `readTomlProfile` 读取配置，把 `base` 和 `layers` 传给 `loadProfile`。已安装的插件可以用 `resolvePackageDirs` 查找，插件包通过 `main` 指向导出 `plugin` 的模块。开发时可用 `watchProfile({ dir, format: "toml", packageDirs })` 监听 profile 和已加载的 bundle。DSH profile 继续用 `readProfileLayers` 读取 YAML。 [TOML 入口](../packages/loader/src/TomlProfile.ts) · [包解析](../packages/loader/src/Resolve.ts)
