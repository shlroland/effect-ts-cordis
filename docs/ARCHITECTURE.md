# effect-ts-cordis 架构（Effect 内核优先）

> 状态：设计基线。实现按文末垂直切片推进；Cordis 兼容门面在语义引擎稳定后再做。

## 命名约定（强制）

| 词           | 含义                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| **Instance** | 对应 Cordis 的 `Fiber`：插件生命周期状态机（Pending / Loading / Active / …）          |
| **Fiber**    | **仅**指 Effect 的并发单元（`Effect.Fiber`）；本仓库领域模型里不要用 Fiber 指插件实例 |
| **Scope**    | Effect `Scope`：资源 finalizer 边界，由 Instance 持有并在 dispose 时关闭              |

兼容门面（Phase 2）对外仍可暴露 Cordis 习惯的 `fiber` 字段名，但内核类型与源码一律用 `Instance`。

## 设计原则

1. **语义在内核，语法在门面**：inject 热加载、isolate realm、committed view、L-Unload 等全部在 Effect 引擎内闭环；兼容层只做 API 形状与 Promise 桥接。
2. **Instance 状态机 ⊃ Scope**：Effect `Scope` 只管 finalizer；Cordis 式热重载由自建 `Instance` 状态机驱动。
3. **先绿语义，后绿语法**：Phase 1 用 Effect 惯用 API 写插件；Phase 2 再提供 `import { Context } from 'cordis'` 形状。
4. **单包起步**：保持仓库单库结构；内部按目录分层，暂不拆 `schemastery-adapter`。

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
  Provide["provide name value"] --> RealmKey["key = ctx.isolate labels name"]
  RealmKey --> Store["Ref HashMap realmSymbol to Impl"]
  Store --> Notify["notify dependents"]
  Notify --> Instances["matching Instances refresh epoch"]
```

- 服务实例按 **isolate realm symbol** 索引，不是按字符串全局唯一。
- `Impl` 记录：`name`、`value`、`ownerInstance`、可选 `check`。
- 就绪广播可用 `SubscriptionRef` / `PubSub`；**消费方是 Instance 监督逻辑**，不是直接改已 Active 插件的 `get` 结果。

### 3. Isolate / Intercept — per-context 不可变快照

- **Isolate**：每个上下文持有 `HashMap<ServiceName, RealmLabel>`（等价 Cordis 原型链 shadow）。`isolate(name, label?)` 派生子上下文，改写该 name 的 realm；同 label 则共享实现空间。
- **Intercept**：**配置合并**，不是方法 AOP。子上下文为某服务附加 config 片段；解析时沿祖先链 merge（服务可自定义 `Config.merge`）。

上下文派生是廉价的不可变更新（`extend` / `isolate` / `intercept`），不做全局 `IsolateTable`。

### 4. Events — 四种调度

| 模式              | Effect 实现要点                                 |
| ----------------- | ----------------------------------------------- |
| `emit`            | fire-and-forget（fork Effect Fiber 或忽略结果） |
| `parallel`        | `Effect.forEach` + 聚合错误                     |
| `bail` / `serial` | 顺序短电路（bail 需保持同步语义出口）           |
| `waterfall`       | 中间件式 `next` 一次调用                        |

监听注册挂在当前 Instance 的 Scope 上，unload 自动摘除。

### 5. Supervisor — 依赖监督

订阅 Registry 变更 → 重算各 Instance 的 target epoch → 触发 reload/unload 链。调试时可导出等待图：`Instance A pending, waiting for service B@realm`。

---

## L2 原生 API 形态（Phase 1 对外）

### 服务组合：Layer 与挂载双轨

对外两种写法，**对内同一个 realm Registry**（不是两套实例库）：

| 形式              | 谁用                 | 写法直觉                                          | 底层                                               |
| ----------------- | -------------------- | ------------------------------------------------- | -------------------------------------------------- |
| **挂载（mount）** | Cordis 语义 / 兼容层 | `provide("database", impl)` → 以后 `ctx.database` | 写入 Registry，触发 Instance epoch                 |
| **Layer**         | 原生 Effect 插件     | `Layer.succeed(Database, impl)` / `Layer.effect`  | 构建/释放时同样 register/unregister；可用 Tag 直取 |

要点：

- Cordis 的「挂在 ctx 上」本质是 Proxy + reflect store；本引擎用 Registry +（Phase 2）Proxy 复现，而非真往对象上写死字段。
- **Layer ≠ 自动热重载**。Layer 偏装配图；动态上下线由 Instance/`Scope` 包住 Layer 的 acquire/release，release 时注销并走 L-Unload。
- Layer **不得绕过 Registry**：若只进 Effect `Context`、不进 Registry，mount 侧的 `inject` 看不到它，双模断裂。

### 静态 `R` 与动态 `inject`：Tag 桥接

|              | Effect `Effect<A, E, R>` | Cordis `inject`            |
| ------------ | ------------------------ | -------------------------- |
| 何时知道依赖 | 编译期                   | 运行期                     |
| 何时满足     | Layer 一次装配齐         | 服务出现才加载、消失就卸载 |
| 运行时痕迹   | 类型擦除，`R` 不在值里   | `inject` 是真值            |

不能单靠 `R` 反推运行时等待列表，也不能单靠字符串 `inject` 做编译期查漏。用 **`Context` Tag（既是类型又是值）** 当共同词汇，并在插件边界提供抹平 API：

```ts
// 概念 API：inject 用 Tag 值；run 的 R 由同一批 Tag 构成
const BotPlugin = plugin({
  name: "bot",
  inject: [Database, Logger], // 运行时：Instance 等 Registry 里这些 Tag
  run: Effect.gen(function*() {
    const db = yield* Database // 编译期：R 含 Database | Logger
    const log = yield* Logger
    yield* events.on("message", handler)
  })
})

const Main = Layer.empty.pipe(
  Layer.provide(DatabaseLive),
  Layer.provide(BotPlugin)
)
```

边界 API 职责：

1. **声明**：`inject: Tag[]` —— Supervisor 用这份列表算 epoch / 等待图。
2. **约束**：`run` 的 `R` ⊆ `inject` 提供的服务（可用类型把 `run` 推成 `Effect<A, E, ServicesOf<typeof inject>>`，避免重复手写）。
3. **物化**：Instance 进入 Loading 时，从 committed view 取出实例，`Effect.provideService` 进局部 Context，再执行 `run`。

与纯 Layer 组合的差别：

- **Layer**：图先满足再跑 —— 适合稳定内核服务。
- **plugin + inject**：`R` 只在**本次 Instance Active 期间**被局部满足 —— 适合可上下线的插件。

字符串 `inject: ["database"]` 留给兼容层；原生路径优先 Tag。不必从 `R` 做宏反推 inject（运行时无 `R`）。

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

验收：移植 Cordis 官方 spec；失败只修 L3，除非证明 L1 语义本身偏差。

---

## 目录结构（单包）

```text
src/
  index.ts                 # Phase1: 导出原生 API
  engine/
    instance.ts            # Instance 状态机 + Scope 绑定
    registry.ts            # realm 服务表 + notify
    supervisor.ts          # epoch / 依赖监督
    events.ts              # PubSub + 调度策略
    context-state.ts       # isolate / intercept / extend 快照
  runtime/
    app.ts                 # 根 Instance / 启动入口
    plugin.ts              # plugin() 定义与挂载
  bridge/                  # Phase2 再填
    context.ts
    service.ts
    promise.ts
test/
  engine/                  # 语义测试（inject 闭环优先）
  compat/                  # Phase2
```

---

## 实现顺序（垂直切片）

```mermaid
flowchart LR
  S1["S1: Instance+Scope+provide"] --> S2["S2: inject ready/unload"]
  S2 --> S3["S3: isolate realms"]
  S3 --> S4["S4: intercept config merge"]
  S4 --> S5["S5: events modes"]
  S5 --> S6["S6: Cordis facade"]
```

| 切片 | 内容                                                                            |
| ---- | ------------------------------------------------------------------------------- |
| S1   | 根上下文、`provide`/`get`、Instance 挂载、Scope finalizer 在 dispose 时必跑     |
| S2   | `inject` 就绪才 Loading→Active；依赖消失走 Unloading；committed view + L-Unload |
| S3   | `isolate` 子树独立/共享服务实现                                                 |
| S4   | `intercept` 配置合并链                                                          |
| S5   | 事件四模式 + 监听随 Instance 回收                                               |
| S6   | Cordis 门面与 spec 移植                                                         |

---

## 相对早期草案的修正

| 旧表述                        | 修正                                                        |
| ----------------------------- | ----------------------------------------------------------- |
| InterceptChain = 方法 AOP     | 配置合并链                                                  |
| 全局 IsolateTable Ref         | per-context 不可变 isolate 快照                             |
| ScopeTree ≈ forks             | Instance 状态机 + 父子 effect 级联；Scope 仅管资源          |
| 领域模型叫 Fiber              | 改称 **Instance**，避免与 Effect Fiber 混淆                 |
| SubscriptionRef 直接热换 get  | 只驱动 epoch；Active 期读 committed view                    |
| 先 Proxy 再内核               | 先 L1/L2，后 L3                                             |
| 过早拆 schemastery 包         | 单包；schema 适配并入 S6 前后按需                           |
| 服务只能挂 ctx / 或只能 Layer | **Layer + mount 双轨**，汇合同一 Registry                   |
| 指望从 `R` 反推运行时 inject  | Tag 同时服务静态 `R` 与动态 `inject`；边界 API 物化 Context |

---

## 成功标准

- Phase 1：用原生 API 写出「数据库服务上下线 → 依赖插件自动起停」demo，且无悬挂计时器。
- Phase 1：调试 API 能打印 Instance 等待原因。
- Phase 2：目标 Cordis spec 子集持续变绿；生态插件通过门面运行，无需改插件源码。
