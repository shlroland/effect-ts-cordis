# DSH 兼容层重构计划

第一阶段的交付目标是让未修改的 DSH 插件在 Effect 宿主中使用 DSH 的服务，完成加载、业务调用、更新和卸载。以 DSH 提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 为行为对照。原版 Loader 和 profile 的接入属于第二阶段。现有 Cordis spec 继续提供回归覆盖。遇到差异时，把 DSH 的具体行为和测试依据写入差异表。[DSH 架构与宿主能力](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/architecture.md) · [语义差异表](SEMANTIC-DIVERGENCES.md)

| 职责                               | 所有者                    | 门面职责                                 |
| ---------------------------------- | ------------------------- | ---------------------------------------- |
| 服务绑定、身份、所有者和依赖者     | `Registry`                | 应用 Cordis 的访问规则，呈现服务值       |
| 插件实例、状态、重载和依赖卸载顺序 | `Instance` 和 `supervise` | 翻译配置钩子、状态和可等待句柄           |
| 资源的清理顺序和执行               | Effect `Scope`            | 适配回调、生成器和 JS disposer           |
| 监听器注册、顺序和分发             | `Events`                  | 适配 Cordis 的参数、`this`、返回值和回调 |
| 按组件查找插件实例                 | Cordis `ctx.registry`     | 按组件身份访问同一批 `Instance`          |

先完成步骤 0。步骤 1 和 2 结束后做步骤 3。步骤 4 使用步骤 2 的资源归属和步骤 3 的重载完成信号。步骤 5 的分发测试可以提前写，监听器清理复用步骤 2。选定真实插件和它的依赖后，就可以在原版 DSH 中记录步骤 6 的预期结果。第二阶段的范围以实际加载行为为准。

## 0. 恢复检查基线

- 当时的热重载基线在 `fiberControl.ts` 缺少 `setFiberInertia` 导入，旧挂载模块则留下了未使用的同名导入。[当前更新入口](../packages/core/src/bridge/internal/fiberControl.ts)
- 先跑 `bun test test/compat/cordis/fiber.spec.ts`，再跑 `bun run check`。制定计划时全量测试是 256 通过、73 跳过、5 失败。五个失败都报告 `setFiberInertia is not defined`，`bun run check` 在 lint 报未使用导入时退出。记录修复后的基线，方便判断后续失败来自哪一步。

## 1. 让 Registry 独占服务绑定

1. **修正绑定身份。** 同一个 Registry 内每次 `provide` 分配唯一身份。注销先记下要释放的绑定，等待该绑定的依赖者清理，再按身份收尾。已释放的句柄重复调用无副作用。同一个 realm 中连续替换时，按绑定身份保留各轮需要清理的旧值和依赖者。
2. **统一查询和写入。** 增加按 `(realm, tag.key)` 查询绑定的内部接口，返回 `Option<Binding>`，同时提供值、所有者和身份。注册与撤回需要通知时，先提交值和元数据。`ctx.set` 校验提供者，并原位修改现有绑定，原注销句柄继续有效。对照 DSH 验证 `provide(name)` 后赋值、跨提供者写入和通知时机。[DSH 的 `set` 实现](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/vendor/cordis/src/reflect.ts#L282-L301)
3. **迁移读路径并删除副本。** 把 `ctx.get`、Proxy、`hasProvided` 和 `Service.resolveIntercept` 一起迁到 Registry。保留 own provision、inject、定义侧和使用侧的访问规则。使用 realm 的原始 symbol 身份。让 committed view 记录注入时选中的绑定，消费者在卸载期间仍可读取该绑定。迁移后删除 `services`、`providerBySlot` 和字符串化 `slotKey`。[Registry 所有权](adr/0003-registry-owns-service-bindings.md) · [当前门面写入](../packages/core/src/bridge/internal/core/provide.ts) · [当前读路径](../packages/core/src/bridge/internal/core/proxy.ts) · [内核 committed view](../packages/core/src/engine/Instance/internal/committed.ts)

**验收。** 被拒绝的注册在 `ctx.foo`、`ctx.get` 和原生查询中都不可见。旧句柄无法撤回同名的新绑定。两个运行时与两个同描述的 symbol realm 互不干扰。`set` 后旧句柄仍可撤回服务。连续替换期间，旧消费者读到各自的旧绑定，新消费者读到当前绑定。先跑 `bun test test/engine/registry.test.ts test/engine/registry-realm.test.ts test/bridge/provide-identity.test.ts`，再覆盖 `reflect`、`isolate`、`shadow`、`intercept` 和 `service-dispose`。

## 2. 把 disposer 的执行交给 Scope

1. **让上下文绑定本轮激活的 Scope。** 插件从入口收到的 `ctx` 在 `await` 后仍把 `ctx.effect`、`ctx.provide` 和监听器注册到同一轮激活。`extend`、`isolate` 和 `intercept` 继承这个归属。用它替换只在同步调用内有效的 `runWithProvideScope`，并把该轮资源注册路径与根上下文显式绑定。
2. **每次 `ctx.effect()` 使用一个顺序 Scope。** 回调仍立即执行。将每个 disposer 注册为 finalizer，手动释放、setup 失败回滚和拥有者卸载共用同一次关闭。用 `Effect.cached` 共享完成结果，适配同步完成、异步等待和错误传播。拥有者的 finalizer 必须能等到手动启动的异步清理完成。
3. **删掉重复的清理执行。** 移除门面 disposer 数组、`runLIFO` 和手动释放的重复遍历。对照 DSH 验证 Promise 和生成器结果、同步抛错和异步拒绝。继续验证异步 disposer 的 setup 等待与生成器停止行为，使用现有跳过项跟踪已知差异。[当前清理实现](../packages/core/src/bridge/internal/core/effect.ts) · [DSH disposer 封装](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/vendor/cordis/src/fiber.ts#L430-L588)

**验收。** 模拟手动释放与卸载重叠，卸载等待同一次异步清理，disposer 仅执行一次。同步 disposer 在调用返回前执行完。setup 中途失败仍清理已注册资源。第一个清理失败后剩余清理仍执行。`async apply` 在 `await` 后提供的服务和注册的资源随依赖撤回而释放。先跑 `bun test test/bridge/effect.test.ts test/bridge/mixin-effects.test.ts test/bridge/plugin-apply.test.ts test/compat/cordis/dispose.spec.ts test/compat/cordis/service-dispose.spec.ts`。

## 3. 让首次加载和显式更新走同一个监督循环

1. **合并组件入口。** 将类构造、`Service.init`、函数和对象 `apply` 适配成统一的调用形式。子上下文、配置、Scope、返回值收集和异常处理只在一条 `Plugin.gen` 路径中完成。锁定类实例的 `this`、初始化等待和初始化失败的行为。
2. **给 Instance 增加显式重载请求。** `supervise` 接受依赖变化和 `update`、`restart` 触发的重载。复用等待依赖者、结束本轮激活、关闭 Scope、创建新 Scope 和 `load` 的顺序。请求捕获本次配置，明确并发请求、依赖同时撤回、失败和 dispose 时各调用方如何结束等待。失败后的显式重试走同一个监督循环。
3. **把 Cordis 行为留在入口。** `fiber.update(config, noSave)` 负责配置解析、提交事件和 `internal/update` 钩子。钩子可以接管本次更新。需要重载时，门面将 `inertia` 和 `await()` 映射到内核的完成信号。使用同一套状态通知替代热重载等待和失败重试中的轮询。删掉 `reloadCordisMount`、它保存的旧 Scope 和 `apply` 副本。将 ADR 0002 中的桥接重载归属标记为已被采用的新实现替代。[门面更新入口](../packages/core/src/bridge/internal/fiberControl.ts) · [内核监督](../packages/core/src/engine/Instance/internal/supervise.ts) · [现有重载 ADR](adr/0002-cordis-hot-reload-h1.md)

**验收。** 重载前先执行旧清理，再执行新 `apply`。闭合旧 Scope 后，新配置关闭的服务从 Registry 消失。并发请求按目标行为完成，`apply` 峰值并发为 1。更新失败可观察，后续显式更新能恢复。更新期间撤去依赖时，实例能回到 `Pending`，依赖恢复后用正确的配置加载。dispose 能结束尚未启动的请求。用 `bun test test/compat/cordis/fiber.spec.ts test/compat/cordis/update.spec.ts test/engine/instance-use.test.ts test/bridge/gold-path.test.ts`，补用门控 Promise 固定关键并发时序。

## 4. 修复公开挂载句柄和 `ctx.registry`

1. **让 Cordis 组件直接挂载一个实际 Instance。** 从 `Instance.use` 提取可由原生图和 Cordis 单组件共用的挂载操作。先装好 inject 信息和句柄，再启动监督。`ctx.plugin`、`ctx.use` 和 `ctx.inject` 当场返回可等待的 Cordis 句柄，`.await()`、`.dispose()` 和 `.update()` 能立即调用。`await` 后拿到的实际插件与句柄指向同一 Instance。原生 `PluginGraph` 调用迁到 `Instance.use`，仓库内先改混合挂载和类插件测试，并记录公开迁移路径。
2. **让 Cordis `ctx.registry` 呈现组件。** `ctx.registry.plugin` 与 `ctx.plugin` 共享上述操作。原生代码通过 `App.launch` 的结果或 Effect 服务取得服务 Registry。实际调用需要 `get`、`has`、`delete` 或遍历时，按组件身份索引已有 Instance，并随卸载清理索引。`replace` 的完整行为在 Loader 接入阶段按真实调用验收。
3. **让测试直接走公开入口。** 删除测试包装器中选第一个子节点和补 `await`、`dispose` 等行为的代码。测试只负责创建和关闭运行时及控制时钟。将挂载等待接到步骤 3 的状态通知。保留 DSH 可因缺依赖而稳定停在 `Pending`，而 `App.launch` 等到所需原生插件 `Active` 的不同完成条件。[当前测试包装器](../test/compat/cordis/harness.ts) · [DSH 动态宿主](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/extensions/cordis-host-runner/src/lifecycle.ts#L22-L32) · [DSH Loader](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/vendor/loader/src/config/entry.ts#L263-L275)

**验收。** 用 DSH 动态宿主的调用顺序直接调用公开入口。覆盖句柄立即可用、失败后的 `.await()` 和 `.dispose()`、缺依赖、销毁后查询、两个同组件挂载的独立清理，以及 Cordis 与原生插件互相读到服务。先跑 `bun test test/bridge test/compat/cordis/fiber.spec.ts test/compat/cordis/inject.spec.ts`。

## 5. 让事件门面复用 Events 的注册与分发

- 给 `Events` 的监听器注册增加顺序选项，支持 `prepend` 和 `once` 的调用时机。将监听器直接注册到步骤 2 的 effect Scope，删掉事件桥为每个监听器额外创建的 Scope 和手动关闭函数。
- 继续用同一份监听器和分发顺序。门面统一处理 Cordis 的多参数、symbol 事件、`this` 和同步或异步的 `next`，让一个分发只执行一次。当前强制 `runSync` 会使异步 `waterfall` 抛 `AsyncFiberError`。同步的 `internal/get` 和 `internal/set` 仍需当场返回。保留 Cordis `serial` 的短路返回和原生 `Events.serial` 的顺序全执行语义。按真实插件所需的过滤规则校验事件范围。[当前事件门面](../packages/core/src/bridge/internal/core/eventsBridge.ts) · [内核 Events](../packages/core/src/engine/Events/internal/core.ts)

**验收。** `prepend` 监听器先运行。异步 `waterfall` 返回下游结果且无重复调用。同步属性访问立即得到结果。`once` 在重复触发下只运行一次。手动释放和插件卸载后均收不到事件。先跑 `bun test test/engine/events.test.ts test/bridge/s6-polish.test.ts test/compat/cordis/events.spec.ts`，再对照 DSH 的真实 `agent/pre-step` 路径。[DSH 的 `time-context` 插件](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/context/time-context/src/index.ts#L199-L242)

## 6. 用未修改的 DSH 插件验收

1. **选定插件和依赖图。** 第一批使用一个 DSH 官方基础服务、一个真正消费它的未修改插件。`tool-cordis` 是候选，它还依赖 `cordisInspect`。先确认依赖闭包和实际运行时导入。保留 DSH 插件的导入路径和 `Context`、`Service` 等公开形状。基础服务使用随 DSH 提供的实现。[DSH 的 `tool-cordis` 插件](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/extensions/tool-cordis/src/index.ts#L4-L22)
2. **跑同一套场景。** 在固定版本的原版 DSH 与 Effect 宿主上，用相同的插件模块、配置和输入比较业务输出、事件顺序、失败传播、配置更新和卸载结果。夹具通过 Effect 宿主的公开入口。记录运行命令、依赖版本和支持范围。
3. **核对第二阶段。** 用同一批插件测试原版 DSH Loader 和目标 profile。按实际触发的 `ctx.registry`、配置更新、组件替换和服务发现调用补齐兼容。将验证通过的范围写入架构文档，并更新 ADR 0002 的验收依据。[DSH profiles 和 bundles](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/docs/architecture.md#profiles-and-bundles)

每个步骤先跑目标测试，再跑 `bun run check`。第一阶段结束时，原生测试和现有启用的 Cordis spec 保持通过，真实插件对照结果可复跑。服务绑定统一存放在 Registry，Scope 执行 disposer，`supervise` 执行重载，兼容测试通过生产挂载句柄运行。

## 验证记录

在本仓库根目录运行以下命令。DSH 源码目录来自提交 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`。脚本通过 Bun 的路径映射在独立进程中选择 Cordis 实现，两个进程加载相同的 DSH 插件和依赖源码。 [固定版本的 DSH 源码](https://github.com/deepseek-ai/deepseek-harness/tree/da0d9842537f4ce472691d53ad9467eaa5a0b0a8) · [对照脚本](../test/compat/dsh/smoke.ts)

```sh
bun run check
bun ./test/compat/dsh/smoke.ts /path/to/deepseek-harness
```

- `storage` 和 `storage-json` 在两套宿主中都拒绝缺少 `root` 的配置，并可正常挂载、写入和读回文件记录。配置更新切换写入目录。更新和卸载都会关闭旧句柄，卸载后服务查询失效。
- `repeat-tool-reminder` 在两套宿主中都通过异步 `tools/post-execute` 添加阈值提醒，通过 `agent/pre-step` 接收用户消息并重置计数。卸载后两个监听器随 Scope 清理。脚本直接调用这两个事件入口。
- 原版 `dsh-scope` 和 Cordis `timer` 的组合验证了按 scope 分发事件、通过 mixin 使用定时器，以及释放 scope 后注销监听器和取消待完成的定时器。
- 原版 `session-projection`、`system-prompt` 和 `tools` 验证了依赖就绪后激活、同名工具按 scope 覆盖、兄弟 scope 之间的隔离，以及卸载后恢复全局工具。测试直接执行查找到的本地工具函数。
- 原版 Loader 通过 `loader.root.update()` 加载由 `storage` 和 `storage-json` 组成的平铺配置。两套宿主均验证了相对路径导入、条目的 `inject` 声明、配置表达式先于 schema 校验解析、更换存储目录，以及移除条目后旧句柄关闭与服务撤销。该场景直接传入解析后的配置条目。 [对照脚本](../test/compat/dsh/smoke.ts)

- 原版 native tool executor 通过 `tools.execute()` 执行合法和非法参数混合的批次。单个 `tools/result` 观察者抛错后，其他观察者仍收到结果。
- 原版 Loader 对 `agent-default-model` 应用 volatile 配置更新，已有服务实例读到新值。条目级 isolate 和 intercept 验证了同一服务绑定迁移后，旧消费者完成清理、新消费者在目标 realm 激活，且各自读取其条目配置。
- 原版 DSH `boot()` 在 Bun 和 Node 上读取最小 `cordis.yml` 并启动存储服务。对照也验证了根 Context 释放和缺失配置文件的启动诊断。
- 原版 DSH HMR 在 Node 上监听本地插件文件，两套宿主都通过连续两次模块替换、激活失败后恢复上一版，以及卸载恢复后的插件。

## 下一阶段的 DSH 回归验证

把 Node HMR 的对照测试迁入仓库，再验证 profile 的包清单和补丁如何改变运行中的插件。沿用上面的 DSH 固定提交，本轮规划在 `2da6702` 上复跑了原版宿主和 Effect 宿主的模块替换、回滚、依赖文件变更和最小 YAML 热更新。

合入顺序为 **PR 1 → PR 2**。PR 1 从 `main` 开始。PR 2 复用 PR 1 的启动命令、依赖锁定和宿主切换逻辑。若 PR 2 发现可复现的宿主差异，另开修复 PR，用同一个场景验证修复前后。运行时行为变更由维护者审阅。

### PR 1 将 Node HMR 对照测试纳入仓库

- [x] 在 `test/compat/dsh/` 增加 Node 测试入口和运行说明。入口是 `dsh-host.ts`（运行说明见其文件头），接收 `DSH_SRC`，校验 checkout 是否为固定提交，并通过 `mise` 使用 Node `24.22.3`。计划原写的 `25.6.1` 不满足 DSH 的 engines（`^24.22.3` 或 `>=26.13.1`），因此改用 `24.22.3`。
- [x] 用两个独立进程运行相同的上游源码和用例，仅切换 Cordis 实现。DSH 侧在 vitest 子进程中运行，loader 侧在 bun 进程中运行。沿用已跑通的 vitest 配置，保留实际文件监听和模块加载。每个用例创建并清理自己的临时目录。
- [x] 在两套宿主验证连续模块替换、激活失败后的回滚、依赖文件变化后的重新加载，以及最小 `cordis.yml` 更新和删除条目后的服务状态。断言最终值和卸载结果。每次文件变更沿用已验证的 5 秒等待上限，超时输出用例和宿主。`cordis.yml` 的三步在 DSH 上不响应，这是记录下来的差异（见 `docs/SEMANTIC-DIVERGENCES.md`），测试断言其没有反应。
- [x] 记录每个场景的完成耗时，超过场景的等待上限即失败，并运行 DSH smoke 和 `bun run check`。`main` 上没有可对照的临时脚本，基线就是仓库入口：DSH 的清单、补丁和依赖变化各约 2 秒，loader 约 0.05–0.2 秒。DSH smoke 已通过。

### PR 2 验证 profile 包清单和补丁重协调

- [x] 复用 PR 1 的入口。在 `test/compat/dsh/` 增加一个与上游 profile 测试同形的最小 fixture。通过原版 `boot()` 启动，包含实际使用的 `package.json`、`cordis.yml`、`cordis.patch.yml` 和两个本地 bundle。先在原版宿主确认文件变更确实进入 HMR 重协调路径。
- [x] 修改包清单中的 bundle 列表，验证新插件激活、被移除的插件卸载，未发生变化的插件保持同一实例。修改 profile 补丁并撤销变更，验证服务读值跟随补丁，释放旧实例后服务表没有残留。
- [x] 在原版宿主先记录文件写入到业务断言成立的耗时。让两套宿主使用同一超时，初始上限为每次变更 5 秒。若原版无法稳定满足，先检查 fixture 的就绪和监听时序，再定上限。
- [x] 用同一用例运行 Effect 宿主。若只在 Effect 宿主失败，记录首个可观察差异，并将修复限定在触发该差异的入口。最后重跑 PR 1 和 `bun run check`。

### 完成条件

从干净检出运行仓库命令，两套宿主都能通过 HMR 和 profile 用例，并且输出能定位失败场景。届时再用同一入口验证桥接代码的精简。完整生产 profile 的包解析与组合，以及 Cordis 跳过项仍按各自的实际覆盖记录。

### 本地复跑与 CI

准备 `dsh-v0.2.3-alpha.4` 对应的 DSH 源码，固定提交为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`。以下命令使用项目约定的本地检出目录，从 ETSC 根目录运行。

```sh
export DSH_SRC="$HOME/.x-repo/github.com/deepseek-ai/deepseek-harness"
mise install node@24.22.3
(cd "$DSH_SRC" && mise exec node@24.22.3 npm:pnpm@11.28.5 -- pnpm --filter . --filter '@deepseek-ai/dsh-hmr...' install --frozen-lockfile)
DSH_PARITY_REQUIRED=1 bun test test/compat/dsh
```

Intel Mac 上如果 pnpm 提示缺少 `@pnpm/exe` 原生包，可给安装命令加 `--pm-on-fail=ignore`，使其继续使用指定版本的 JavaScript 入口。`dsh-parity` CI job 会准备固定的源码和依赖，并启用 `DSH_PARITY_REQUIRED=1`。默认运行 `bun run check` 时，缺少 DSH 环境的对照测试会保留跳过提示。

安装范围包含 Vitest 所在的根包和 HMR 依赖图。该发布标签的全工作区锁文件包含与其他包 manifest 不一致的条目，按此范围安装可以继续使用 `--frozen-lockfile`。

## 2026-12-02 核对

按上面各步的验收命令，在当前 `main` 上重跑。DSH 检出是 `/tmp/dsh-src`，提交 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`。

| 步骤        | 结果                                                                                                                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1 Registry  | `registry`、`registry-realm`、`provide-identity`、`reflect`、`isolate`、`shadow`、`intercept`、`service-dispose` 通过。门面里已经没有 `services`、`providerBySlot`、`slotKey`。                              |
| 2 Scope     | `dispose`、`service-dispose`、`mixin-effects`、`plugin-apply` 通过。disposer 抛错或拒绝时，其余 finalizer 仍按顺序执行，错误写入 `ctx.logger`，`Scope.close` 成功。`effect.test.ts` 的两例已改成这个结果。   |
| 3 supervise | `fiber`、`update`、`instance-use`、`gold-path` 通过。                                                                                                                                                        |
| 4 挂载句柄  | `test/bridge`、`inject`、`replace` 通过。兼容测试从 `Context.make` 拿根，句柄上的 `await` / `dispose` / `update` 是公开入口。`ctx.registry` 按组件索引，提供 `get`、`has`、`delete`、`plugin`，不是 Map。    |
| 5 Events    | `events`、`s6-polish`、`events.spec` 通过。异步 `waterfall` 返回下游结果。仍跳过 `events.dispatch` 和 `events._hooks`。监听器经由 `ctx.effect` 挂到激活 Scope 上。                                           |
| 6 DSH       | `bun test test/compat/dsh` 第二次 **13 通过**。同一天第一次有 5 个失败，都是宿主超时：组件替换用了 33 秒，entry-config 的 patch 时间线是空的。`smoke.ts` 这次没有重跑。语义差异表里的四条 DSH 分歧保持不变。 |

Cordis 兼容套件是 **158 通过 · 7 跳过**。这 7 条是内部形状，清单在 [`STATUS.md`](../test/compat/cordis/STATUS.md)。语义差异表里原先标成未完成的 accessor、isolate 符号表、FiberState、`registry.replace` 和 L-Unload 已经落地。
