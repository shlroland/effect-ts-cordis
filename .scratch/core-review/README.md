# @etsc/core 1.2.0 审查记录

2026-12-14 · 工作树 `a3427c2` · core 最近提交 `d1a4233` · Bun 1.4.4 · Effect 4.1.4

**建议先处理卸载卡住、资源释放顺序和服务隔离。** 这几类故障能让运行中的程序一直等待、继续使用已经释放的资源，或把状态写到另一份服务上。在既有检查通过的环境中仍能复现。

检查覆盖包清单、56 个 TypeScript 源文件、运行时与类型测试、打包产物。按 [生命周期契约](../../docs/ARCHITECTURE.md#L81)、[已知差异](../../docs/SEMANTIC-DIVERGENCES.md)、[绑定所有权](../../docs/adr/0003-registry-owns-service-bindings.md) 及仓库测试判断。下列优先级是本次审查建议。没有修改运行时代码或原测试。

## 复现方法

在仓库根目录执行

```sh
bun .scratch/core-review/run.ts
node_modules/.bin/tsc --noEmit -p .scratch/core-review/tsconfig.json
```

每个编号链接到相应脚本。脚本逐项打印预期和实测，`DIFF` 表示两者不同。它只汇报差异，正常跑完退出 0。连续三次输出一致，共 32 条差异。A1 的三个触发方式合并记录，得到 30 组观察，其中包括两个类型缺口和五个需明确契约的边界行为。多个现象可能共用根因。

## 优先修复的 10 项

| 编号 | 触发方式和实测影响 | 定位与修复建议 |
|---|---|---|
| [L1](Instance.ts#L39) | 依赖被撤回时，`tapStatus` 在 `Unloading` 抛错，150 ms 后提供者仍在等，清理次数为 0。移除监听器并显式销毁后才完成。Cordis 的 `internal/status` 同样可触发。 | [supervise L230](../../packages/core/src/engine/Instance/internal/supervise.ts#L230) 在清理之前直接派发状态。即使通知抛错也要关掉本轮 Scope、释放依赖、结算重载，再报告异常。已有[直接销毁用例](../../test/compat/cordis/status-dispose.spec.ts)未走依赖撤回路径。 |
| [L2](Instance.ts#L68) | 父插件因缺依赖而卸载，在 finalizer 内挂载子插件。父级已经回到 Pending，仍有 1 个子挂载，其服务还能读取。 | [supervise L236](../../packages/core/src/engine/Instance/internal/supervise.ts#L236) 只处理一次子列表快照。[lifecycle L333](../../packages/core/src/engine/Instance/internal/lifecycle.ts#L333) 只挡永久销毁。开始卸载时就要停止本轮子注册，下一轮加载时恢复。 |
| [L3](Instance.ts#L92) | 销毁正在等待的原生插件。finalizer 释放资源并唤醒等待方，实际顺序为 `release → use`。加载逻辑仍然能运行。 | [use L38](../../packages/core/src/engine/Instance/internal/use.ts#L38) 和 [supervise L199](../../packages/core/src/engine/Instance/internal/supervise.ts#L199) 在同一个 Scope 注册，后注册的资源先关闭。需要先停止并等待加载任务，再释放它使用的资源，保留依赖方先清理顺序。 |
| [R1](Registry.ts#L30) | `get(tag, realm, { strict: true, generation })` 等待 owner 状态时，先注销旧绑定，再让 owner Active。该绑定在表内时从未就绪，读取却成功返回 `old`。 | [Registry L257](../../packages/core/src/engine/Registry/internal/core.ts#L257) 仅在等待前检查代次。状态和 check 回调返回后复核同一 realm 的绑定身份，指定代次失效时返回 `ServiceNotFound`。保留正常清理期间的读取语义。 |
| [R2](Registry.ts#L55) | `root.isolate("db").isolate("db","blue")` 读写了外层匿名服务，真正的 blue 未变化。另一用例中，跨字符串隔离边界的子插件还继承了外层注入。 | [assemble L210](../../packages/core/src/bridge/internal/core/assemble.ts#L210) 只记录 Symbol，[realm L8](../../packages/core/src/bridge/internal/core/realm.ts#L8) 优先使用继承值。让字符串也形成显式边界，统一读取、写入和注入判断。参见[隔离测试](../../test/compat/cordis/isolate.spec.ts)。 |
| [B1](Bridge.ts#L25) | 保留插件重启前的 ctx。旧 `activeScope` 已 Closed，仍能用 `set` 把新服务从 2 改成 stale，还能挂出新的子服务。 | [provide L26](../../packages/core/src/bridge/internal/core/provide.ts#L26) 和 [plugin L105](../../packages/core/src/bridge/internal/core/plugin.ts#L105) 复用同一 Instance。写入和挂载时校验调用方所属激活周期。 |
| [H1](Replace.ts#L15) | 挂载选项 `inject:["late"]` 让实例等待。替换组件后该选项消失，late 从未提供，实例却变成 Active 并执行一次。 | [plugin L206](../../packages/core/src/bridge/internal/core/plugin.ts#L206) 只读取新组件的声明。保留每个挂载的外部选项，按[原挂载规则](../../packages/core/src/bridge/internal/pluginEntry.ts#L73)重新合并。 |
| [H2](Replace.ts#L41) | 旧组件从另一个插件注入 db。换成不依赖 db 的组件时，旧清理读取 `ctx.db` 抛出 `without inject`，即使 db 一直可用。 | [plugin L216](../../packages/core/src/bridge/internal/core/plugin.ts#L216) 在旧清理前覆盖注入信息。让旧清理继续使用原有依赖视图，新一轮加载开始时再切换。 |
| [D2](Disposal.ts#L35) | 异步插件取得资源后挂起。先销毁，再放行 Promise 返回清理函数。清理次数始终为 0。 | [pluginEntry L158](../../packages/core/src/bridge/internal/pluginEntry.ts#L158) 先等待 Promise 再登记清理，监督任务中断后登记步骤丢失。为迟到的清理函数保留执行路径，避免无限等待未结束的 Promise。 |
| [D3](Disposal.ts#L59) | 卸载含异步生成器的插件，放行第一个 yield 后仍然执行下一步，卸载被第二个等待阻塞。手动调用 disposer 则会进入 finally 并清理。 | [effect L44](../../packages/core/src/bridge/internal/core/effect.ts#L44) 手动清理设置 aborted，Scope 的 release 未设置。两条路径应一致停止迭代，并保留已收集的清理。 |

## 其他 13 项运行时差异

| 编号 | 触发方式和实测结果 | 定位与处理方向 |
|---|---|---|
| [B2](Bridge.ts#L40) | 异步 `internal/update` 监听器接管更新并成功返回，不调用 next。监听器收到 new，`config` 和 `effectiveConfig` 仍是 old，重启再次加载 old。固定版本 DSH 两个字段都为 new。 | [fiberControl L255](../../packages/core/src/bridge/internal/fiberControl.ts#L255) 在 Promise 分支提前返回。区分接管和重载，为最新有效更新保留原始值和解析值，避免旧 Promise 覆盖更新的配置。 |
| [B3](Bridge.ts#L57) | 已销毁的 ctx 注册 `internal/status` 明确报错，之后另一插件挂载和销毁时，该回调仍被调用 4 次。 | [eventsBridge L40](../../packages/core/src/bridge/internal/core/eventsBridge.ts#L40) 在 Scope 检查前写入同步监听表。将注册和移除放进同一资源边界。 |
| [B8](Bridge.ts#L153) | 先由生命周期触发一次 `once("internal/status")`，再显式 `parallel` 派发同名事件，总共调用 2 次。 | [eventsBridge L42](../../packages/core/src/bridge/internal/core/eventsBridge.ts#L42) 同步表和事件总线各自维护 once。让两条路径共用一次性标记。 |
| [H3](Replace.ts#L58) | 两个旧实例一起替换，首个 `internal/replace` 监听器抛错后，仅一个实例能在组件注册表中找到。 | [plugin L222](../../packages/core/src/bridge/internal/core/plugin.ts#L222) 在迁移循环中间发通知。应先完成全部迁移或完整回滚，不能留下表外实例。 |
| [H4](Replace.ts#L73) | 根上下文替换后，派生上下文再次挂载旧引用，得到 `old → next → old`，组件表里出现两份实现。 | [plugin L84](../../packages/core/src/bridge/internal/core/plugin.ts#L84) 每个上下文新建别名表，组件表却共享。让别名和组件表有相同的生命周期。 |
| [B5](Bridge.ts#L101) | 挂载的 `options.entry` 抛错，组件表大小为 0，父级子列表却留下 1 个 Pending 实例。 | [use L36](../../packages/core/src/engine/Instance/internal/use.ts#L36) 创建并登记后才调用 [plugin L141](../../packages/core/src/bridge/internal/core/plugin.ts#L141) 的回调。初始化失败时需要回滚子实例。 |
| [D4](Disposal.ts#L76) | 类型接受 `ctx.effect(() => [first, second])`，执行时报 Invalid effect。固定版本 DSH 按 second、first 清理。 | [utils L186](../../packages/core/src/bridge/internal/utils.ts#L186) 的 Effect 4.1.4 `Predicate.isObject` 排除了数组。补上数组这种合法的 Iterable。 |
| [B6](Bridge.ts#L126) | 访问关联服务上的 `foo.test`，已声明的 accessor 在 get 和 set 中都收到 undefined，丢失 foo 接收者。 | [traceable L120](../../packages/core/src/bridge/internal/traceable.ts#L120) 传入 Symbol，但 [utils L68](../../packages/core/src/bridge/internal/utils.ts#L68) 仅匹配字符串属性。 |
| [B7](Bridge.ts#L142) | `extend({tag:42})` 后直接 use 能读到 42，改用 inject 或先 isolate 再 use 则报 without inject。 | [assemble L228](../../packages/core/src/bridge/internal/core/assemble.ts#L228) 没保留实际调用者，[proxy L201](../../packages/core/src/bridge/internal/core/proxy.ts#L201) 遇到中间代理停止查找。派生路径应保留扩展属性。 |
| [R3](Registry.ts#L67) | 错误对象的 cause 指向自身，`ctx.logger.error` 抛出 RangeError，影响原始异常的记录。 | [logger L91](../../packages/core/src/bridge/internal/core/logger.ts#L91) 递归展开 cause 和聚合异常时要检测重复引用。 |
| [R4](Registry.ts#L83) | 导出器只接收 error，名称为 constructor、toString 等时仍接收到 debug。 | [Logger L102](../../packages/core/src/engine/Logger/internal/core.ts#L102) 按名称读取级别时仅使用配置自身定义的键。 |
| [R5](Registry.ts#L88) | 配置片段有名为 `__proto__` 的自有键。合并后该键消失，嵌套的 enabled 被当成可读的顶层属性。影响限于该次返回对象。 | [EngineContext L78](../../packages/core/src/engine/EngineContext/internal/core.ts#L78) 合并时按普通数据属性复制，保持浅合并契约。 |
| [L4](Instance.ts#L103) | 等待 db 的实例销毁后仍报告 `waiting for service db`，会误导状态面板。 | [lifecycle L242](../../packages/core/src/engine/Instance/internal/lifecycle.ts#L242) 发布终态时清空 waitReason。 |

## 两个类型缺口

[类型复现](Types.ts) 在项目严格配置下通过编译。对照组直接调用 `App.launch(graph)` 会保留 Host 要求，正确提供 Host 后插件进入 Active。以下两种写法都能赋给没有环境要求的 Effect，运行才发现缺少服务。

- [T1](Types.ts#L30) [use L66](../../packages/core/src/engine/Instance/internal/use.ts#L66) 用四个 `any` 接收图，返回类型只要求 Registry。缺少宿主服务时，子实例进入 Failed，原因是 `Service not found: audit/host`。建议与 App.launch 共用宿主依赖推导，并保留动态等待能力。
- [T2](Types.ts#L31) [graph L49](../../packages/core/src/engine/Plugin/internal/graph.ts#L49) 公开的 `makeGraph(graph.nodes)` 没有从节点推导出原来的环境要求，重建后直接 launch 得到 ChildFailed。若定位为低层构造器，应明确其类型责任，避免默认为已满足所有宿主要求。

## 五个需明确契约的边界行为

以下实测均能重复。脚本中的 expected 表示建议行为，不能据此直接判定兼容性回归。

| 编号 | 实测与边界 | 建议 |
|---|---|---|
| [A1](Launch.ts#L46) | [launch L112](../../packages/core/src/runtime/internal/launch.ts#L112) 挂载完成后，在等整图就绪时超时、子节点失败或被中断。调用方在外层 Scope 内处理结果，先启动的插件仍为 Active，能收到共享事件。外层 Scope 关闭后清理恰好一次。 | 当前只承诺随 Scope 关闭。若失败后会在同一 Scope 内重试，建议给每次启动独立的资源边界，并在失败时立即清理。与[挂载中断测试](../../test/runtime/interrupted-mount.test.ts)的时间点不同。 |
| [D1](Disposal.ts#L13) | [pluginEntry L45](../../packages/core/src/bridge/internal/pluginEntry.ts#L45) 普通 function 声明有 prototype，被当成构造器。返回的清理函数执行 0 次，箭头函数对照为 1 次。固定版本 DSH 也为 0。 | 先明确文档并推荐箭头函数或对象 apply。改变类识别规则前需评估兼容性。 |
| [B4](Bridge.ts#L86) | [fiberInject L33](../../packages/core/src/bridge/internal/fiberInject.ts#L33) 同一方法叠加两个 Inject，两依赖齐备时方法运行两次，随后清理两次。固定版本 DSH 也执行两次。 | 文档标明按装饰器注册，或另行决定同一方法是否应合并为一次。 |
| [D5](Disposal.ts#L89) | [effect L82](../../packages/core/src/bridge/internal/core/effect.ts#L82) `await ctx.effect(async …)` 得到另一层函数。传给 `fiber.leak` 返回 false，插件卸载时已经清理。 | 当前以原函数身份跟踪所有权。需要转交时保存原句柄，用原句柄 leak。明确 await 所得包装是否也应支持转交。 |
| [H5](Replace.ts#L87) | [plugin L190](../../packages/core/src/bridge/internal/core/plugin.ts#L190) 替换对象插件只换 Config 并复用原 apply，组件按同一函数识别，两次得到的配置均为 v1。 | 明确同一 callback 的元数据能否替换。需要刷新时同时更新 runtime.Config，或要求使用新 callback。 |

## 验证与局限

- 核心相关用例 `bun test --coverage test/engine test/runtime test/bridge test/compat/cordis` 得到 412 通过、5 跳过、0 失败。Bun 统计本轮所有载入文件的行覆盖率为 96.41%，含测试辅助代码。它不能证明各种异步顺序均被测试。
- 首轮全仓运行时，Loader 的 `watchProfile > rereads every bundle patch` 一次超过 5 秒。单独复跑通过，默认环境全仓复跑 563 通过、14 跳过。未找到证据将这次超时归因于 core。
- 使用仓库指定的 DeepSeek Harness 版本 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 和 Node 24.22.3，执行下列命令，lint、类型检查与全仓测试均通过。共 572 通过、5 跳过、0 失败。跳过的是 Cordis 的两项 inspect、两项事件内部结构及一项根实例内部字段。另对 B2、B4、D1、D4 直接运行了该版本的 Cordis 实现作比较。
- 用 `bun pm pack` 打包 core 和旧包，在独立临时目录解包并使用本机 Effect 4.1.4。核对包内源码、主入口、子路径转发、事件声明合并和独立类型检查，均通过。没有发布包。未覆盖所有满足 peerDependencies 的版本。
- 这些复现独立于默认测试集。短时限用于观察阻塞，L1、D3 还分别用主动销毁、放行后续等待来验证阻塞点。结果适用于当前工作树，不能穷尽所有并发时序。

```sh
DSH_SRC="$HOME/.x-repo/github.com/deepseek-ai/deepseek-harness" DSH_PARITY_REQUIRED=1 bun run check
```
