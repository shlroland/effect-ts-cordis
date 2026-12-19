# S7 原生插件实施计划

交付一套仓库内新插件的标准写法，以及可以运行和复制的示例。沿用现有 `Plugin`、`App` 和 `Instance` API。先把现有 bot 示例扩展成一次真实业务调用，再用同一套服务和插件验证运行时配置与兼容接入。[作者指南](NATIVE-PLUGIN-GUIDE.md) · [现有原生示例](../examples/plugin-gen-demo.ts)

合入顺序为 **PR 1 → PR 2 → PR 3**。PR 1 从 `main` 开始。PR 2 复用 PR 1 的插件。PR 3 依赖 PR 1 的服务契约，并在 PR 2 合入之后更新作者指南。DSH HMR 和 profile 回归验证可独立进行。

## 作者契约

| 位置        | 作者写什么                                                                                                                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 服务契约    | 声明服务接口与 `Plugin.service(name)<T>()` 标识。提供者与消费者导入同一个标识。涉及 I/O 的方法返回 Effect，由调用者执行。                                            |
| 提供者      | 用 `Plugin.effect` 注册服务。用 `Effect.acquireRelease` 获取和释放资源。初始化失败通过 Effect 的错误通道返回。                                                       |
| 消费者      | 把 `[Database]` 传给 `Plugin.effect` 或 `Plugin.gen`，声明运行时要等待的服务。在生成器中用 `yield* Database` 读取。                                                  |
| 应用入口    | 用 `Plugin.provide` 或 `Plugin.mergeAll` 组图。在应用 Scope 中用 `App.launch` 启动整图。需要独立挂载或卸载时，宿主用 `Instance.use` 和 `Instance.dispose` 管理实例。 |
| Cordis 接入 | 宿主用 `Context.from(launched)` 附加门面。兼容服务的键与原生标识对齐，服务接口以真实插件提供的形状为准。                                                             |

依赖数组和正文里的 `yield*` 使用同一组服务标识。类型检查会发现生成器使用了数组漏列的服务。普通 Effect Layer 适合提供应用级基础设施，参与动态依赖等待的服务由 Plugin 注册到 Registry。[现有依赖 API](../packages/core/src/engine/Plugin/internal/core.ts) · [启动 API](../packages/core/src/runtime/internal/launch.ts)

## PR 1 验证纯原生插件的完整生命周期

- [ ] 从 `main` 开始。改动 `examples/plugin-gen-demo.ts` 和 `docs/NATIVE-PLUGIN-GUIDE.md`。如果需要把示例纳入现有检查，调整 `tsconfig.json`。
- [x] 保留 Database 提供者和 Bot 消费者。查询和 `ping()` 返回带类型化错误的 Effect。Scope 管理内存 SQLite 连接。[服务实现](../examples/NativePlugins.ts)
- [x] 运行 `bun examples/plugin-gen-demo.ts`。Bot 返回 `pong`，Scope 退出后查询报告连接已关闭。示例加入 TypeScript 检查范围。
- [x] 现有 Instance 测试覆盖故障路径。示例通过公开入口断言查询结果及连接关闭，并使用 `App.launch` 默认的 5 秒单实例等待上限。

## PR 2 验证同一插件在不同 realm 的运行

- [x] 双 realm 示例复用 Database 和 Bot，作者指南包含配置和事件用法。[双 realm 示例](../examples/native-plugin-lifecycle.ts)
- [x] 在同一宿主里用同一 Registry 和 Events 挂载两套插件。用 `MountSettings.isolate` 选择 realm，用 `MountSettings.intercept` 提供配置。监听插件校验配置，根据事件中的 realm 处理请求，Scope 管理订阅。
- [x] 运行示例并观察两套插件返回各自的配置值。撤回 East 的 Database 后，East 的 Bot 与监听插件进入 `Pending`，West 继续处理事件。重新挂载后 East 恢复，且只响应一次。断言在 `events.parallel` 完成后执行。
- [x] 全量测试覆盖 realm、配置、事件和 Instance。示例最多等待 5 秒确认状态或事件处理结果。状态等待失败时报告实例和 `waitReason`。

## PR 3 验证原生作者与 Cordis 接入的边界

- [ ] 在 PR 2 后合入。改动 `docs/NATIVE-PLUGIN-GUIDE.md` 和 `docs/ARCHITECTURE.md`。只有现有混合宿主测试无法展示作者指南中的行为时，才补 `test/bridge/gold-path.test.ts`。
- [x] 用独立示例演示宿主侧的 `Context.from(launched)`。原生消费者使用 Cordis 提供的 Database，Cordis 消费者通过门面显示原生服务返回的结果。[混合宿主示例](../examples/mixed-plugin-demo.ts)
- [x] 混合宿主示例断言业务返回值，以及 Cordis 提供者卸载和替换后两类消费者的状态与结果。现有混合宿主测试随全量测试通过。
- [x] 运行 `bun run check` 和三份示例。固定版本的 DSH smoke 在原版 Cordis 与 Effect 宿主均通过。

每个 PR 单独通过对应检查。若实际示例要求变更公共 API 或运行时语义，把触发场景和最小变更单独交给维护者审阅。S7 完成时，作者能按指南写出一个可调用、可配置、可卸载的插件。生产 DSH profile 和已安装包的缓存失效由独立的 DSH 对照用例验证。[DSH 验证计划](DSH-BRIDGE-PLAN.md)
