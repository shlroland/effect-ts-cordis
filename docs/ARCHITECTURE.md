# effect-ts-cordis 架构（Effect 内核优先）

按主题查阅[架构决策记录](adr/README.md)。领域术语见 [CONTEXT.md](../CONTEXT.md)。

> 状态：设计基线。实现按文末垂直切片推进；Cordis 兼容门面在语义引擎稳定后再做。
>
> 当前[原生插件示例](NATIVE-PLUGIN-GUIDE.md)用 Bun 从类型推导等待清单。core 也支持显式声明依赖。[`$` 注入方案](./PLUGIN-DOLLAR-INJECT.md)仍是草案。

## 命名约定（强制）

| 词           | 含义                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| **Instance** | 对应 Cordis 的 `Fiber`：插件生命周期状态机（Pending / Loading / Active / …）          |
| **Fiber**    | **仅**指 Effect 的并发单元（`Effect.Fiber`）；本仓库领域模型里不要用 Fiber 指插件实例 |
| **Scope**    | Effect `Scope`：资源 finalizer 边界，由 Instance 持有并在 dispose 时关闭              |

兼容门面（Phase 2）对外仍可暴露 Cordis 习惯的 `fiber` 字段名，但内核类型与源码一律用 `Instance`。

## 设计原则

1. **Effect 优先，差异入表**（见 [ADR-0001](adr/0001-effect-first-over-cordis-parity.md)）：与 Effect Scope/Layer/结构化并发冲突时偏向 Effect；Cordis 差异记入**已知语义差异表**。表内缺口可由 Phase 2 门面补；表外 spec 失败仍当 L1 bug。Phase 1 **硬约束**：L-Unload、父子级联、committed view、inertia（见差异表）。
2. **Instance 状态机 ⊃ Scope**：Effect `Scope` 只管 finalizer；热重载由自建 `Instance` 状态机驱动（满血状态集：Pending / Loading / Active / Unloading / Failed / Disposed）。
3. **先绿原生，后绿门面**：Phase 1 用 Effect 惯用 API 写插件；Phase 2 再提供 `import { Context } from 'cordis'` 形状。
4. **包依赖单向**：基础包定义扩展契约，上层插件注册具体实现。依赖方向由 [workspace 依赖检查](#workspace-依赖检查) 验证。
5. **语法在门面**：兼容层只做 API 形状与 Promise 桥接，不把隔离表 / Instance 状态 / 事件语义塞进 Proxy。

---

## 全景分层

```mermaid
flowchart TB
  subgraph phase2 [Phase2_Compat_later]
    CordisPlugins["Cordis/Koishi plugins"]
    Facade["Facade: Context Proxy / Service / Promise bridge"]
  end

  subgraph phase1 [Phase1_Effect_Engine]
    NativeAPI["Native API: plugin / provide / inject / events"]
    Semantic["Semantic: Instance / Registry / Isolate / Intercept / Events"]
    Kernel["Effect Kernel: Scope / Ref / SubscriptionRef / PubSub / Fiber"]
  end

  CordisPlugins --> Facade
  Facade --> Semantic
  NativeAPI --> Semantic
  Semantic --> Kernel
```

| 层 | 名称            | 职责                                                 | Phase |
| -- | --------------- | ---------------------------------------------------- | ----- |
| L0 | Effect Kernel   | Scope、Ref、Stream、PubSub、Effect Fiber、结构化并发 | 1     |
| L1 | Semantic Engine | Instance 状态机、服务表、isolate/intercept、事件调度 | 1     |
| L2 | Native Surface  | Effect 第一公民 API（无 Proxy）                      | 1     |
| L3 | Cordis Facade   | Proxy Context、Service 基类、Promise 桥、包名别名    | 2     |

---

## L1 语义引擎（核心）

### 1. Instance — 插件生命周期状态机

对应 Cordis `Fiber` 的灵魂，**不是** `Scope.fork` 的别名，也**不是** Effect `Fiber`。

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Loading: depsReady
  Loading --> Active: runnerOk
  Loading --> Failed: runnerError
  Active --> Unloading: depsLost_or_dispose
  Unloading --> Pending: depsMissing
  Unloading --> Loading: depsReadyAgain
  Failed --> Loading: update_retry
  Pending --> Disposed: parentRetire
  Active --> Disposed: parentRetire
  Failed --> Disposed: parentRetire
  Unloading --> Disposed: parentRetire
```

关键不变量（必须写进测试）：

- **Committed view**：进入 Loading 时冻结依赖快照；Active/Unloading 期间 `get` 只读该快照，不因 Registry 热更新而变脸。
- **Inertia**：转换进行中不重入；新目标 epoch 排队，当前转换结束后再跟。
- **L-Unload**：服务 `provide` 注销时，先通知依赖方 unload，并等待它们完成，再卸自身。
- **父子级联**：子 Instance 的 insert/retire 是父 Instance 上的 tracked effect；父 unload 级联子 dispose。

每个 Instance 内嵌一个 Effect `Scope`：`on` / `setInterval` / 自定义资源一律 `addFinalizer`；状态机负责何时 `Scope.close`。

### 2. Registry — realm 键控服务表

```mermaid
flowchart LR
  Provide["provide Tag value"] --> RealmKey["key = ctx.isolate + Tag.key"]
  RealmKey --> Store["Ref Context / realm map"]
  Store --> Notify["notify dependents"]
  Notify --> Instances["matching Instances refresh epoch"]
```

- **API 键是 `Context.Key` / `Plugin.service`**（底层 Effect Context 身份 = `tag.key` 字符串）。
- Phase 1 单 realm：`Ref<Context>`；多 realm / isolate 后再按 realm 分表。
- `Impl` 以后可附：`ownerInstance`、可选 `check`。
- 就绪广播可用 `SubscriptionRef` / `PubSub`；**消费方是 Instance 监督逻辑**，不是直接改已 Active 插件的 `get` 结果。

### 3. MountSettings

`App.launch(graph, { settings })` 和 `Instance.use(graph, { settings })` 将同一份挂载设置传给图中的每个插件节点。单独调用 `Instance.use` 时，`parent` 决定销毁关系，省略 `settings` 会使用空设置。

- `MountSettings.isolate(settings, name, label?)` 为服务选择 realm。在同一个 Registry 中，同名服务使用相同标签时共享绑定。省略标签会创建独立的 realm。
- `MountSettings.intercept(settings, name, fragment)` 追加服务配置片段。插件通过 `ServiceConfig.ServiceConfig` 的 `get(name)` 读取浅合并结果，后面的同名字段覆盖前面的字段。

这两个操作都会派生新的设置。Cordis 的 `ctx.isolate()` 和 `ctx.intercept()` 因此可以在同一个 Instance 上派生多个 Context。

### 4. Events — 调度模式（S5 已落地）

| 模式        | Effect 实现要点                                                             |
| ----------- | --------------------------------------------------------------------------- |
| `emit`      | fire-and-forget（`forkChild` + ignore）                                     |
| `parallel`  | `Effect.forEach` + `concurrency: "unbounded"`；等待完成，fail-fast          |
| `serial`    | 顺序跑完所有 listener（**≠** Cordis `serial` 的 async bail）                |
| `bail`      | 顺序短电路 + `isBailed`；返回 `Option`（Effect 异步；Cordis 同步出口 → S6） |
| `waterfall` | 共用 `on`；可选 `next` + 最内层 `inner`；`next` 至多一次                    |

- **契约**：ambient `EventMap` 每键为 `{ payload, error }`（declaration merging）；工具类型 `EventPayload` / `EventError`。
- **注入**：`Instance.use` 造（或 `options.events` 注入）一份共享 hub，经 `load` 的 `provideService(Events)` 进入插件正文。
- **生命周期**：`on` 挂在 Active Scope 上，unload / dispose 自动摘除。
- **库不内置业务/系统事件名**（`EventMap` 默认为空）；Cordis `internal/*` 类事件不在 L1，留给应用或 S6 门面。

### 5. Supervisor — 依赖监督

订阅 Registry 变更 → 重算各 Instance 的 target epoch → 触发 reload/unload 链。调试时可导出等待图：`Instance A pending, waiting for service B@realm`。

---

## L2 原生 API 形态（Phase 1 对外）

### 服务组合：Layer、Plugin、挂载

对外三条入口，**对内同一个 realm Registry**（不是两套实例库）：

| 形式                       | 谁用                 | 写法直觉                                                      | 底层                                              |
| -------------------------- | -------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| **挂载（mount）**          | Cordis 语义 / 兼容层 | `provide("database", impl)` → 以后 `ctx.database`             | 写入 Registry，触发 Instance epoch                |
| **Layer**                  | 稳定内核服务         | 原版 `Layer.succeed` / `Layer.effect` / `Layer.provide`       | 图先满足再跑；构建/释放时同样 register/unregister |
| **Plugin**（Layer 类似物） | 可上下线的原生插件   | `Plugin.service` + `Plugin.effect` / `gen` + `Plugin.provide` | Instance 按图等待/卸载；节点可独立上下线          |

要点：

- Cordis 的「挂在 ctx 上」本质是 Proxy + reflect store；本引擎用 Registry +（Phase 2）Proxy 复现，而非真往对象上写死字段。
- **Layer ≠ 自动热重载**。动态等待/卸载是 `Instance.use(图)` 的语义，不写进作者业务 `gen` 里。
- Layer / Plugin **不得绕过 Registry**：若只进 Effect `Context`、不进 Registry，mount 侧看不到服务，双模断裂。
- 字符串 `inject: ["database"]` 只留给兼容层；原生路径不手写第二份 inject 数组。

### Plugin 图：实现也是 Plugin

**节点都应是 Plugin**，不要出现「只有 Bot 是 Plugin，Database/Logger 靠图外 `provideService`」的断图。每个 Plugin 两边都有：

| 端               | 含义                                 |
| ---------------- | ------------------------------------ |
| **requirements** | 运行时要等待的插件服务（入边）       |
| **provides**     | 本插件向 Registry 注册的服务（出边） |

```text
DatabaseLive ──provides Database──┐
                                   ├──▶ BotLive
LoggerLive   ──provides Logger────┘
```

仓库示例用 [Bun 插件](../packages/bun-plugin/README.md)推导依赖。下面的 `BotLive` 直接读取两个服务，Bun 在加载模块时把它们写入节点的 `requirements`。

```ts
import { Plugin } from "@etsc/bun-plugin/auto"

const Database = Plugin.service("database")<{ readonly query: (sql: string) => string }>()
const Logger = Plugin.service("logger")<{ readonly info: (msg: string) => void }>()
const Bot = Plugin.service("bot")<{ readonly ping: () => string }>()

const DatabaseLive = Plugin.effect(Database, function*() {
  return { query: (sql) => `ok:${sql}` }
})
// requirements: []    provides: Database

const LoggerLive = Plugin.effect(Logger, function*() {
  return { info: (msg) => console.log(msg) }
})

const BotLive = Plugin.effect(Bot, [Database, Logger], function*() {
  const db = yield* Database
  const log = yield* Logger
  return {
    ping: () => {
      log.info("ping")
      return db.query("SELECT 1")
    }
  }
})
// requirements: [Database, Logger]    provides: Bot
```

### 组图 API：类比 Layer，不要多次 `Instance.use`

三次 `Instance.use(叶子)` 是手动装节点，不是描述图。作者面应对齐 Layer：

```ts
const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

const mount = Effect.gen(function*() {
  yield* Instance.use(AppLive) // 一次挂上整图
})
```

或并列：

```ts
const AppLive = Plugin.mergeAll(DatabaseLive, LoggerLive, BotLive)

const mount = Effect.gen(function*() {
  yield* Instance.use(AppLive)
})
```

| Layer                            | Plugin                      | 含义                                 |
| -------------------------------- | --------------------------- | ------------------------------------ |
| `Layer.provide`                  | `Plugin.provide`            | 用上游 satisfies 下游 `requirements` |
| `Layer.merge` / `mergeAll`       | `Plugin.merge` / `mergeAll` | 并列节点                             |
| `Layer.build` / `Effect.provide` | `Instance.use`              | **一次**把组合结果挂进运行时         |

与 Layer 的差别：`Plugin.provide` / `merge` 产出的是 **多节点 Plugin 图**（边 + 节点），不要焊成无法部分卸载的单块；`Instance.use` 按图注册后，上游 unload 仍可驱动下游 Unloading。

### `pipe`：接 Effect 的 `Pipeable`

**Plugin / PluginGraph 实现 `pipe`；Instance 不为组图实现 `pipe`。**

- 类型与实现：`effect/Pipeable` 的 `Pipeable` interface + `pipeArguments`（或 `Pipeable.Prototype` / `Class` / `Mixin`），与 `Layer` 同构。
- `Plugin.provide` 等做成 dual（data-last 供 `.pipe`，data-first 直接调用）。
- `Instance.use` 返回 `Effect`；后续链式用 **Effect 的 `pipe`**，不要 `Instance.pipe` 组依赖。

```ts
// 组图：Plugin.pipe
const AppLive = BotLive.pipe(
  Plugin.provide(DatabaseLive),
  Plugin.provide(LoggerLive)
)

const mount = Effect.gen(function*() {
  yield* Instance.use(AppLive).pipe(
    Effect.tap(() => Effect.log("app mounted"))
  )
})
```

### 静态 `R` 与动态等待

|              | Effect `R`                      | 运行时等待列表                         |
| ------------ | ------------------------------- | -------------------------------------- |
| 何时知道依赖 | 编译期（`yield*` 自动加宽 `R`） | Bun 加载或构建时生成，或由作者显式声明 |
| 何时满足     | 真跑时由局部 Context 提供       | Instance 等 Registry 齐后再 Loading    |
| 问题         | 类型会擦除                      | 不能从裸 `Layer`/`Effect` 反推 `R`     |

约定（强制）：

1. **热加载等待清单必须是 `Plugin.service` 品牌 Tag**（不得靠裸 `Context.Service` 充当 hot-load 依赖）。
2. **`Plugin.service` 定义标识，`Plugin.effect` 和 `Plugin.gen` 创建节点**。`Plugin.effect` 的第一个参数决定返回值的类型，正文可以直接返回服务对象。
3. **运行时只读取节点的 `requirements`**。生成清单时无需执行插件正文。
4. **图类型** `PluginGraph<Provides, E, R, Unlisted>`
   - `Provides` 是图写入 Registry 的服务标识。两个 key 不同的服务可以有相同的值类型。
   - `R` 是正文剩余的 Effect Context 需求。
   - `Unlisted` 是正文读取、但未声明运行时等待的插件服务标识。
5. **原生插件的依赖写法**
   - [自动推导](NATIVE-PLUGIN-GUIDE.md#声明服务并读取依赖)。从 `@etsc/bun-plugin/auto` 具名导入 `Plugin`，直接调用 `Plugin.gen(fn)` 或 `Plugin.effect(tag, fn)`。Bun 插件从每个节点的 `R` 提取带 `PluginId` 品牌的字面量键。宿主服务留在 `R` 中，`Unlisted` 为 `never`。如果漏配转换，构造节点时会抛出 `InvalidRequirement`。
   - 从 `@etsc/core` 导入 `Plugin` 时，可以显式声明依赖。依赖都来自插件服务时，用 `Plugin.gen([Database], fn)` 或 `Plugin.effect(tag, [Database], fn)`。数组形式检查 `R ⊆ IdentifiersOf<Requires>`。
   - 正文还需要宿主服务时，core 支持在单节点图上用 `.pipe(Plugin.requires(Database))` 追加等待。该操作更新节点的 `requirements` 与 `Unlisted`，保留正文推导出的 `R`。只等待、不读取的依赖也可以这样追加。
6. **`Plugin.provide`** 合并提供者与消费者的服务标识，只消除 key 匹配且已声明等待的依赖。
7. Instance 加载时等待 `requirements`，把 Registry 值注入正文，再执行正文。`App.launch` 的 Effect 类型保留由宿主提供的需求。

边角约定：

- **`Plugin.requires` 仅单节点图**（先声明依赖再 merge/provide）。
- Bun 推导出节点依赖自身时会报错。core 会从显式清单中过滤节点自身提供的服务键。
- **同一 tag 重复** → 去重。
- **非品牌条目 / 多节点 requires** → `InvalidRequirement`。
- **不采用**干跑 / 探测 / `requires ≡ R` 全等。

最小可运行示意：[examples/plugin-gen-demo.ts](../examples/plugin-gen-demo.ts)（`bun examples/plugin-gen-demo.ts`）— `Plugin.provide` 组图后 `App.launch`。

API 分工：

| API                     | 产物        | 作用                                                   |
| ----------------------- | ----------- | ------------------------------------------------------ |
| `Plugin.service`        | 品牌化标识  | 标识 Registry 中的插件服务                             |
| `Plugin.effect` / `gen` | Plugin 节点 | 自动推导或手动声明等待清单，`effect` 另声明 `provides` |
| `Plugin.requires`       | 单节点图    | dual；只合并值级热加载依赖                             |
| `Plugin.provide`        | Plugin 图   | `Provides` 并集；`R` 对 `P2` 做 `Exclude`              |
| `Plugin.merge*`         | Plugin 图   | `Provides` / `E` / `R` 并集                            |
| `Instance.use`          | Effect      | **一次**装载图；按节点等待 / 卸载                      |

其它约定：

- 无 Proxy；异步边界留在 Effect；不在内核调用 `Runtime.runPromise`。
- 原生插件与未来兼容插件共享同一 L1。

---

## L3 兼容门面（Phase 2，后置）

```mermaid
flowchart LR
  OldPlugin["old plugin ctx.db.query"] --> Proxy["Context Proxy"]
  Proxy --> Bridge["Promise bridge at async exits"]
  Proxy --> L1["L1 Semantic Engine"]
  Bridge --> L1
```

门面只做：

- `Context` Proxy getter/setter（对齐 inject 校验与 realm 解析）
- `Service` 基类、`mixin`、callable service
- 在 `emit` / 用户 async 方法等出口做 Promise 桥（同步 API 如 `bail` 不桥）
- 可选：`package.json` overrides / exports 伪装 `cordis`
- 对外若需兼容 Cordis 的 `ctx.fiber`，映射到内核 `Instance`，不引入第二套生命周期

**不做**：把隔离表、Instance 状态、事件语义放进 Proxy。

Registry 按 realm 持有服务值、提供者和绑定身份。Cordis 的 `ctx.registry` 按组件查找已挂载的 Instance。原生调用从 `App.launch` 返回值取得服务 Registry，或从桥接上下文读取 `ctx.serviceRegistry`。原生 `PluginGraph` 通过 `Instance.use` 挂载。 [服务绑定 ADR](adr/0003-registry-owns-service-bindings.md)

`ctx.plugin`、`ctx.use` 和 `ctx.inject` 同步返回可等待的挂载句柄。内核监督循环管理首次加载、依赖变化和显式重载。Effect Scope 按注册顺序的逆序清理每轮激活的资源。Events 维护统一的监听器集合和分发顺序。 [DSH 兼容层重构计划](DSH-BRIDGE-PLAN.md)

兼容验收以未修改的 DSH 插件在两套宿主中的可观察行为为准。直接挂载验证覆盖 `storage`、`storage-json` 和 `repeat-tool-reminder`。原版 Loader 的对照场景覆盖两款存储插件经由配置条目加载、更新和卸载。Cordis spec 提供回归覆盖。 [复跑命令和验证结果](DSH-BRIDGE-PLAN.md#验证记录) · [已知语义差异](SEMANTIC-DIVERGENCES.md)

---

## Bun workspace 目录结构

### Workspace 依赖检查

运行 `bun test test/architecture` 可以单独执行[依赖测试](../test/architecture/dependencies.test.ts)。CI 通过 `bun run check` 执行同一组测试。

- 从根目录 `package.json` 的 `workspaces.packages` 发现各包，检查 `dependencies`、`peerDependencies` 和 `optionalDependencies` 构成的工作区依赖图是否有环。
- `@etsc/event` 不依赖其他工作区包。`@etsc/core` 只允许依赖工作区内的 `@etsc/event` 和 `@etsc/shared`。`@etsc/agent-runtime` 只允许依赖工作区内的 `@etsc/core`、`@etsc/event`、`@etsc/shared` 和 `@etsc/session-persistence`。这些规则覆盖直接依赖和间接依赖。新增插件时，由插件依赖运行时并注册服务，例如 [工具权限策略](adr/0006-tool-permissions.md)。
- 对可发布包的 `src` 检查静态导入、类型导入、再导出以及使用字符串字面量的 `import()` 和 `require()`。文件路径必须留在包内，外部包必须在本包声明。根目录安装的依赖和 `devDependencies` 不计入运行时依赖。运行时计算的模块名由宿主和加载器处理。

### 事件机制

[`@etsc/event`](../packages/event/README.md) 统一导出三种机制。需要插件参与执行流程时使用 `Events`。订阅时需要立即读取当前值时使用 Effect 原生的 `SubscriptionRef`。只关心接入后发生的实时事件时使用 `EventFeed`，每个订阅者独立缓冲。Session 的持久化记录和宿主事件协议由各业务包定义。

### 核心目录

```text
packages/event/src/        # Events、SubscriptionRef、EventFeed
packages/core/src/
  index.ts                 # Phase1: export * as App / MountSettings / Events / Instance / Plugin / Registry / ServiceConfig
  engine/
    MountSettings.ts       # 公共门面：isolate + intercept maps
    Events.ts              # 公共门面：on / emit / parallel / serial / bail / waterfall
    Instance.ts            # 公共门面（对齐 Effect Layer.ts 形态）
    Plugin.ts
    Registry.ts
    ServiceConfig.ts       # 公共门面：yield* ServiceConfig 再 .get
    MountSettings/internal/
    Events/EventMap.ts     # ambient { payload, error } 表
    Events/internal/       # 转发至 @etsc/event，兼容已有导入路径
    Instance/internal/     # 状态机 + Scope + use / load / supervise
    Plugin/internal/       # service / effect / gen / provide / graph
    Registry/internal/     # realm 服务表
    ServiceConfig/internal/
  runtime/
    App.ts                 # 原生启动糖门面
    internal/launch.ts     # App.launch + LaunchTimeout / ChildFailed
  bridge/                  # Phase2 / S6：Cordis Proxy 等
packages/effect-ts-cordis/  # 原 npm 包名及子路径的转发入口
packages/effect-oxc/       # 私有 lint 工具
examples/
  plugin-gen-demo.ts       # App.launch 端到端 demo
test/
  engine/                  # 语义测试（inject 闭环优先）
  runtime/                 # App.launch 等
  compat/                  # Phase2
```

根导出对齐 Effect：消费方 `import { App, MountSettings, Events, Instance, Plugin, Registry, ServiceConfig } from "@etsc/core"`；仓库内部用 `import * as Plugin from ".../Plugin.ts"`（禁止从 barrel `index.ts` 回导）。用法为 `App.launch` / `Plugin.service` / `MountSettings.isolate|intercept` / `yield* ServiceConfig.ServiceConfig` / `yield* Events.Events` / `Instance.use` / `Registry.layer`（类型写作 `App.Launched`、`MountSettings.MountSettings`、`Events.Events`、`Instance.Instance`、`Plugin.PluginGraph`、`Registry.Registry`、`ServiceConfig.ServiceConfig`）。

**原生启动（已落地）**：`App.launch(graph, { name?, settings?, events?, logger?, within? })` = 默认 `Registry.layer` + `Instance.use` + 等待每个 **子** Instance Active，返回 `{ root, registry, events, logger, mountSettings }`；`Effect.addFinalizer` → `Instance.dispose(root)`（调用方 `Effect.scoped`）。超时 → `LaunchTimeout`；子节点 Failed → `ChildFailed`。应用边界仍自己 `Effect.runPromise` / `ManagedRuntime`（内核不 `run*`）。

**Mount root**：`use` / `launch` 创建的父 Instance 只做 Scope / dispose 级联，**不**经 supervise，children Active 时 root 仍可停在 Pending。

**事件**：库不发射内置生命周期事件；需要「就绪」由应用扩展 `EventMap` 自行 `emit`。Cordis 风格初始/系统事件放到 **S6 门面** 再对标。

---

## 实现顺序（垂直切片）

```mermaid
flowchart LR
  S1["S1: Instance+Scope+provide"] --> S2["S2: inject ready/unload"]
  S2 --> S3["S3: isolate realms"]
  S3 --> S4["S4: intercept config merge"]
  S4 --> S5["S5: events modes"]
  S5 --> S6["S6: Cordis facade"]
  S6 --> S7["S7: native plugin paradigm"]
```

| 切片 | 内容                                                                                                                                                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1   | 根上下文、`provide`/`get`、Instance 挂载、Scope finalizer 在 dispose 时必跑                                                                                                                                                          |
| S2   | 按 Plugin `requirements` 就绪才 Loading→Active；依赖消失走 Unloading；**硬**：L-Unload、父子级联、committed view、inertia                                                                                                            |
| S3   | `MountSettings.isolate` + realm-keyed Registry；`Instance.use(graph, { settings })`（**已落地**）                                                                                                                                    |
| S4   | `MountSettings.intercept` + `ServiceConfig`（`yield*` 实例再 `.get`）；浅合并 plain fragments（**已落地**）                                                                                                                          |
| S5   | Events 六模式 + `{payload,error}` EventMap + `Instance.use` 共享 hub（**已落地**）                                                                                                                                                   |
| S5.x | 原生 `App.launch` + example + 文档（**已落地**）；内置生命周期事件留给 S6                                                                                                                                                            |
| S6   | Cordis 门面：**已收尾** — R0–R4、P1 callable、childCtx、`plugin(Class\|fn\|{apply})`、`effect`（同步和异步清理）、`isolate`/`intercept`/`mixin`、`internal/get\|set`、Service traceable。仍开放：Cordis spec 子集对照、accessor 全量 |
| S7   | **原生插件范式**：S6 之后，本库第一公民插件如何编写与运行（见下）                                                                                                                                                                    |

### S7 — 原生插件编写与运行范式（规划）

S6 解决「别人的 Cordis 插件怎么跑进来」。S7 解决 **我们自己的插件** 在双轨并存后的标准写法，避免作者默认抄 Proxy/`ctx.plugin`。

建议交付（实现时再拆 issue，此处只定方向）：

1. **作者指南**。现有指南覆盖服务、依赖、启动、Scope 清理，以及在同一宿主中挂载 Cordis 插件。[编写原生插件](NATIVE-PLUGIN-GUIDE.md)
2. **与 Cordis 门面的边界**：原生路径不依赖 Proxy；何时必须走 L3（复用生态）vs 何时应写 L2（新代码、Effect 类型）。
3. **可运行范例集**。基础 Bot 使用 Scope 管理数据库连接。双 realm 示例展示 isolate、intercept、跨插件事件和依赖恢复。混合宿主示例展示两种插件互用服务。[基础 Bot](../examples/plugin-gen-demo.ts) · [双 realm](../examples/native-plugin-lifecycle.ts) · [混合宿主](../examples/mixed-plugin-demo.ts)
4. **（可选）DX 增强**：`$` 注入等见 [PLUGIN-DOLLAR-INJECT.md](PLUGIN-DOLLAR-INJECT.md)——属 S7 候选，不阻塞指南与范例。

**前置**：S6 门面可用且差异表对门面补丁有结论；S7 不重开 L1 语义，只定 **推荐范式与文档/示例**。

### 第一可演示切片（已定）

- **范围**：S1+S2 一起交付；**不含** isolate / intercept / events（单一默认 realm）。
- **作者面最小集**：`Plugin.service` / `effect|gen` / `provide|merge*` + `Instance.use` + Registry `provide`/`get`。
- **调试**：能打印 `Instance X waiting for service Y`（可简陋）；epoch 为内部细节，不进稳定调试合约。
- **生命周期**：依赖缺失 → L-Unload 后落 **Pending**（可恢复）；Loading 失败 → **Failed**（可再进 Loading）；满血状态集保留。
- **入口**：第一刀以 `Effect.gen` + 显式根 Instance/Registry 为准（内核不 `runPromise`）；其后已补 `App.launch`（见上）。
- **双模 Registry**：Plugin 图 `provides` 与裸 `Registry.provide`（mount）都写入同一 Registry，并能触发依赖方刷新。
- **错误**：生命周期失败用 `Schema.TaggedError`（或同等 typed error），与业务 `E` 区分。
- **差异表**：[docs/SEMANTIC-DIVERGENCES.md](SEMANTIC-DIVERGENCES.md)。

#### S1+S2 验收场景（测试钉死）

1. provide Database → Bot `requirements` 满足 → Bot Active，且能使用 DB
2. 撤掉 Database → Bot 先 Unloading（finalizer 跑完）→ Pending；无悬挂计时器
3. 再次 provide Database → Bot 回到 Active
4. Loading 期 Bot runner 抛错 → Bot Failed；Pending 等待时可调试「谁在等谁」
5. 父 Instance dispose → 子 Instance 级联 Disposed

---

## 相对早期草案的修正

| 旧表述                                | 修正                                                                                   |
| ------------------------------------- | -------------------------------------------------------------------------------------- |
| InterceptChain = 方法 AOP             | 配置合并链                                                                             |
| 全局 IsolateTable Ref                 | 每次挂载的不可变 isolate 映射                                                          |
| ScopeTree ≈ forks                     | Instance 状态机 + 父子 effect 级联；Scope 仅管资源                                     |
| 领域模型叫 Fiber                      | 改称 **Instance**，避免与 Effect Fiber 混淆                                            |
| SubscriptionRef 直接热换 get          | 只驱动 epoch；Active 期读 committed view                                               |
| 先 Proxy 再内核                       | 先 L1/L2，后 L3                                                                        |
| 过早拆 schemastery 包                 | 单包；schema 适配并入 S6 前后按需                                                      |
| 服务只能挂 ctx / 或只能 Layer         | **Layer + Plugin + mount**，汇合同一 Registry                                          |
| 手写 `plugin({ inject, run })`        | 用 `Plugin.gen` 或 `Plugin.effect` 编写原生插件，Instance 按 `requirements` 管理热插拔 |
| 在运行时从 `R` 反推依赖               | Bun 在类型擦除前提取插件服务键，也可由作者在 core 中显式列出依赖                       |
| 干跑任意 Effect 收集依赖              | 不采用（与探测一并放弃）                                                               |
| Database/Logger 图外 `provideService` | **实现也是 Plugin 节点**（`requirements` + `provides` 成图）                           |
| 多次 `Instance.use(叶子)`             | **`Plugin.provide` / `merge*` 组图 + 一次 `Instance.use`**                             |
| 自研 pipe / Instance.pipe 组图        | Plugin 接 **`effect/Pipeable` + `pipeArguments`**；Instance 不组图                     |

---

## 成功标准

- Phase 1（第一刀 = S1+S2）：上节五条验收场景全绿；调试能打印等待原因；无悬挂计时器；committed view / inertia 已为硬约束（见差异表）。
- Phase 1 其后：S3 isolate、S4 intercept/ServiceConfig、S5 Events（含 Instance 注入与公共导出）已落地。
- Phase 1 S5.x：原生 `App.launch` / example / 文档已落地；内置生命周期事件与 Cordis 全面对标放到 S6。
- Phase 2 / S6：目标 Cordis spec 子集对照差异表变绿；表内允许门面补丁；生态插件通过门面运行，无需改插件源码。
- Phase 2 / S7：原生插件编写与运行范式（指南 + 范例 + L2/L3 边界）；可选 `$` DX；不重开 L1 语义。
