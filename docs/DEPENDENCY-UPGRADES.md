# ETSC 依赖升级记录

2026-12-20 · 版本取自工作区清单、[锁文件](../bun.lock)、`bun outdated --recursive` 和 npm 发布标签。候选版本是本次核对的快照，实施前再确认。各项可独立决定。

## 已升级到 TypeScript 7.1.2（2026-12-21）

工作区统一使用 `typescript@7.1.2`。根项目、文档站、effect-oxc 和 Bun 插件的 peer 均固定到这个版本。冻结安装后，锁文件、`bun pm ls --all` 和磁盘上的编译器均只有 TS 7。安装 [Bun 插件](../packages/bun-plugin/README.md)的应用也需升级到这个版本。使用已打包的 JavaScript 时无需安装编译器。

- `bun install` 通过 [Effect TSGo](https://github.com/Effect-TS/tsgo) 0.79.0 给本地编译器打补丁。`tsc -v` 应为 `7.1.2+effect-tsgo.0.79.0`。后续升级时一起检查这两个版本。`@effect/language-service` 仅保留为 tsconfig 插件标识，旧 npm 包已移除。`bun run effect:diagnostics` 扫描 498 个文件，0 错误、0 警告、498 条提示。
- [Bun 插件](../packages/bun-plugin/src/Transform.ts)复用一个 Worker，通过独立消息端口接收每个模块的改写结果，移除了原型的固定缓冲区。同步加载最多等待 30 秒，通信超时后清理 Worker，下一次请求重新创建。每次分析都用新快照读取依赖，再释放快照。新增用例检查超过 64 KiB 的结果和包含 Unicode 的源码。
- [架构测试](../test/architecture/dependencies.test.ts)和 [effect-oxc](../packages/effect-oxc/src/oxlint/rules/no-unused-internal.ts) 直接使用 TS 7 的异步解析和语法树 API。架构测试增加了无插值模板字符串和 `import = require()` 的越界导入断言。Logger 在 `Effect.suspend` 内分流同步和异步导出器，保留失败处理。
- 根项目、文档站和 effect-oxc 类型检查、Bun Lint、dprint 及 `bun run pack:release` 通过。另在独立项目中安装本次打包的插件、Core、Event 和原版 TypeScript 7.1.2，生命周期示例及 8 项插件测试通过。移走 TypeScript 后会立即提示缺少 peer 依赖。
- 工作区首次 `bun run check` 有两项会话恢复测试超过默认 5 秒限制，按默认配置单独复跑该文件，9 项全过。`bun test --timeout 15000` 和随后使用默认限制的 `bun run check` 全量运行均为 1041 项通过、14 项跳过、0 项失败。仓库未改测试超时。
- 文档站在默认的 10 秒启动限制下仍会超时，重试时还遇到一次预渲染连接重置。隔离副本临时将 Nitro 等待 Wrangler 的上限延长至 45 秒，设置 `BUN_CONFIG_MAX_HTTP_REQUESTS=2` 后生成 100 页，构建返回 0。关闭预览进程时仍记录 143。仓库未改构建配置。
- 还需在 Linux CI 和编辑器中复验，尤其是长驻进程重新载入 Lint 规则时能否刷新诊断。

### 迁移前的验证记录

以下记录来自 macOS x64 和 Bun 1.5.0 上的隔离副本。双版本方案、WASM 方案及其临时配置仅用于对照。

| 试验             | 结果                                                                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 仅替换检查命令   | 保留项目的 TS 6 依赖，用独立 TS 7.1.2 执行根目录、文档站、effect-oxc 的 `tsc --noEmit`，均通过。普通 tsc 不运行 Effect 专项诊断。                                                                                      |
| 直接替换全部依赖 | `@effect/language-service@0.87.5` 在 prepare 阶段拒绝 TS 7。继续测得根项目 49 个错误，35 个来自 Bun 插件，14 个来自架构测试。effect-oxc 单独检查有 132 个错误，Bun Lint 无法执行自定义规则，12 项相关测试中 7 项失败。 |
| 双版本原型       | 根项目和两个子项目类型检查、Bun Lint、dprint、17 项 Bun 插件、架构和 Logger 测试、`bun run pack:release` 独立消费端验证均通过。Effect 扫描 497 个文件，0 错误、0 警告、498 条建议。                                    |

### 双版本过渡方案的验证记录

1. 用 [Effect TSGo](https://github.com/Effect-TS/tsgo) 0.79.0 的 `effect-tsgo tsc@7.1.2 --noEmit -p tsconfig.json` 并行验证，先保留现有检查。原型切换默认检查时使用 `effect-tsgo patch --typescript`、`effect-tsgo diagnostics --project tsconfig.json --format json`，调整配置的 schema 路径。配置中插件名称仍为 `@effect/language-service`。这组版本有明确的匹配关系，后续一起核对。
2. [TS 7.1 的 API](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) 与旧 API 不兼容。原型使用微软的 [TS 6 兼容包](https://devblogs.microsoft.com/typescript/announcing-typescript-7.0/) `@typescript/typescript6@6.0.2`，实际解析到 TS 6.0.3。只将 [Bun 插件](../packages/bun-plugin/src/Transform.ts)、[内部导出检查](../packages/effect-oxc/src/oxlint/rules/no-unused-internal.ts) 和 [架构测试](../test/architecture/dependencies.test.ts) 的编译器导入指向该包。Bun 插件原型把 TS 6 peer 改为自身的兼容包依赖，正式迁移前还要评估安装体积及文档说明。
3. [Logger](../packages/core/src/engine/Logger/internal/core.ts) 的同步写入会接收可能返回 Promise 的导出器。新检查器对 `Effect.sync` 返回 Promise 报出 `promiseInEffectSuccess`，默认导致检查退出码为 2。当前代码后续已接管 Promise。原型用 `Effect.suspend` 分支返回 `Effect.void` 或启动后台处理的 Effect，继续捕获异步失败。未关闭告警，5 项 Logger 测试均通过。
4. 正式切换前补跑全量测试、编辑器诊断和补全、Linux CI 的冻结安装及文档站生产构建。打包脚本验证了现有发布集合。另将原型插件、Core 和 Event 三个本地 tarball 安装到只直接声明 TS 7.1.2 的独立消费端，运行插件生命周期示例及 7 项消费端测试，全部通过。不要直接扩大该插件的 TypeScript peer 版本范围。

同一副本、同一份源码上，未加载 Effect 补丁的根项目类型检查单次用时为 TS 6 的 27.07 秒和 TS 7 的 4.96 秒。双版本原型含 Effect 检查单次用时 4.02 秒。机器负载和缓存状态会变化，以上仅用于判断是否值得继续。macOS 临时目录需用物理路径（`cd -P`），避免同一文件同时以 `/var` 和 `/private/var` 解析而产生重复的 unique symbol 类型。

**Zod 仍需单独处理。** 在保留 TS 6 API 的副本中使用原版 TS 7.1.2、相同的 `GOMEMLIMIT=3GiB` 做对照。混合运行时示例改用 Zod 4.6.7 后，40.61 秒时在[投影注册](../examples/mixed-runtime/Run.ts#L33)处报告 TS2589（类型实例化过深）。改回与 DSH 一致的 4.6.6 后，2.89 秒通过。TS 7 能定位这一问题，暂时继续保持两个包的 Zod 版本一致。

### Bun 插件直接使用 TS 7.1 新 API 的补充验证

**插件可以完全移除 TS 6。** 上述双版本方案适合作为过渡。另一个隔离原型只使用 TypeScript 7.1.2 的 [语法树和异步编译器接口](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/)，独立消费端的依赖树中没有 TypeScript 6 或兼容包。

- [转换逻辑](../packages/bun-plugin/src/Transform.ts)需要从调用结果类型中读取 `_R` 和 `_Provides`，并按 `PluginId` 的唯一符号识别服务。新接口提供了相应的符号、签名、类型查询能力，跨文件调用和别名都能处理。
- [加载钩子](../packages/bun-plugin/src/Plugin.ts)支持同步 `require()`。macOS x64 上，`typescript/sync` 的 `new API()` 在 Bun 1.5.0 中读取子进程 `stdout._handle.fd` 失败，同一用例在 Node 下通过。原型在 Bun Worker 中调用 `typescript/async`，每次读取新快照，通过共享内存把插入位置和代码传回加载钩子。同步等待期间会阻塞调用线程。
- 插件单独类型检查、Bun Lint 和 6 项插件测试通过，覆盖同步加载和 `Bun.build`。另用插件、Core、Event 三个本地包安装独立消费端，生命周期示例及 7 项用例通过，包含隐藏同名变量、可选依赖、自依赖拒绝和仅修改辅助文件后的重载。插件测试会启动这些用例，不能将两组数量相加视为独立覆盖。
- 正式采用前应测量多模块冷启动和热重载开销，验证 Worker 异常退出、超时恢复、进程清理和跨平台支持。原型每次重新建快照，回复缓冲区固定为 64 KiB，超时为 12 秒。若 Bun 的同步客户端兼容问题得到解决，优先复测直接调用，简化加载路径。

### 单版本原型验证（含 effect-oxc 和架构测试）

把根项目、文档站、effect-oxc 的 TypeScript 依赖和 Bun 插件的 peer 依赖全部固定为 `7.1.2`，合并前述 Bun 插件、Logger 和 `@effect/tsgo@0.79.0` 改动。清空隔离副本的依赖目录后运行 `bun install --frozen-lockfile --backend copyfile`。检查 `bun.lock`、`bun pm ls --all` 和安装目录，工作区仅解析到 `typescript@7.1.2`，无 TS 6、`@typescript/typescript6`、旧语言服务包或额外的 WASM 编译器。补丁后的 `tsc -v` 为 `7.1.2+effect-tsgo.0.79.0`。

- [架构测试](../test/architecture/dependencies.test.ts)只需要语法树。用 `typescript/async` 的 `API.createSourceFile` 解析源码，按文件释放资源，用 `typescript/ast` 和 `node.forEachChild` 遍历。保留普通字符串和无插值模板字符串的识别。6 项测试全部通过，包含真实发布包扫描和 7 条违规导入的路径、行号及原因断言。
- [effect-oxc](../packages/effect-oxc/src/oxlint/rules/no-unused-internal.ts) 只有 `no-unused-internal` 需要迁移。Bun Lint 允许插件在模块顶层用 `await` 预先分析工作区，规则回调可同步读取诊断。更新了修饰符、绑定名、签名、默认类型和父节点判断。同步 WASM 方案也能运行，但会多装约 51 MiB 的编译器文件，最终原型采用异步接口。
- 用相同的两个文件对照 TS 6 和 TS 7。未使用的内部声明、公开重导出、泛型默认类型、属性和方法签名泄漏共输出 8 条诊断，消息与行列逐字节一致。别名、命名空间和解构中已使用的值均未误报。方法参数中的 `Def.Hidden` 两版都在相同位置重复报告一次，共 7 个不同位置。只检查公开文件时也能识别来自另一文件的内部类型。
- 根项目、文档站和 effect-oxc 类型检查、`bun run lint`、17 项架构、插件和 Logger 测试及 `bun run pack:release` 均通过。Effect 诊断覆盖 498 个文件，0 错误、0 警告、498 条提示。
- 全量测试的前两次运行分别有 2 项和 1 项超过默认 5 秒限制，涉及会话恢复、长任务和 ModuleCache。三个文件按默认设置单独复跑，16 项均通过。第三次仅对该命令使用 `bun test --timeout 15000`，160 个文件中 1041 项通过、14 项跳过、0 项失败。跳过项涉及未配置的 DSH 对照环境和 Cordis 内部行为，未改仓库超时配置。
- 文档站仍会触发此前 TS 6 基线也出现过的 Nitro 等待 Wrangler 启动超时。预热和直接调用本地 Wrangler 都未能稳定满足 10 秒限制。只在隔离副本中把 Nitro 的等待上限临时延长到 45 秒，使用原来的 `npx wrangler` 启动方式，构建返回 0 并生成 100 页。预览子进程关闭时仍记录 143。该调整不包含在原型补丁中。
