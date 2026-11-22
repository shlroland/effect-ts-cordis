# Plugin `$` 注入方案（设计稿 · 暂缓实现）

> **状态**：蓝图已存档，**尚未落地、不要实现**。先完成 S1+S2（显式 `requires`）；`$` DX 留待之后重做。自动依赖收集结论见 §11（**暂不考虑**）。\
> **取代意向**：落地后，弱化 [ARCHITECTURE.md](./ARCHITECTURE.md) 里「双写 `yield* Tag` + `Plugin.requires`」为主 DX；保留静态 `requires` 作为可选快车道。\
> **命名**：注入句柄叫 **`$`**（对齐 Effect 老 `gen` adapter）；不用 `_`（易读成忽略）。

---

## 1. 问题

热加载需要**值级**等待列表；Effect `R` 在编译后擦除。现写法：

```ts
Plugin.effect(Probe, function*() {
  yield* Database
  return { ready: true as const }
}).pipe(Plugin.requires([Database]))
```

Tag 出现两遍，丑；干跑/`yield*` 探测缺陷多（条件分支、副作用、与「先等再跑」鸡生蛋）——已否决。

目标：

- Tag **正文只写一次**（动态路径）
- **不干跑、不改 JS `using`**
- 仍能做 epoch / 等待图 / L-Unload
- 与静态声明路径共存

---

## 2. 统一入口：`$` 读服务；`requires` 只管何时等

**`$` = 读 Plugin Tag 的唯一推荐入口**（已就绪则直接取；未就绪则挂起并登记）。\
**静态 `requires` / `Plugin.requires` = 只影响等待策略与开机等待图，不是另一套取值 API。**

```mermaid
flowchart LR
  Static["Static requires list"] -->|"eager wait before body"| Ready["Tag in local view"]
  Body["yield star dollar Tag"] --> Hit{"Already ready?"}
  Hit -->|yes| Return["Return service"]
  Hit -->|no| Suspend["Suspend and wait"]
  Suspend --> Ready
  Ready --> Return
```

| 机制                                | 职责                                                     |
| ----------------------------------- | -------------------------------------------------------- |
| `requires` 数组 / `Plugin.requires` | **提前**等齐这些 Tag，再进正文；进 committed 并集        |
| `$(Tag)`                            | **取值**；已有则立即返回并记 touch；没有则 SuspendedWait |
| `$.optional(Tag)`                   | 软读；不阻塞；默认不进 epoch                             |

因此静态先等齐后，正文用 `$` 读已有服务——**调用式与属性式都可以**（见下）。

### 3 种读法（同一套 `$`）

| 写法                 | 含义               | 何时好用                           |
| -------------------- | ------------------ | ---------------------------------- |
| `yield* $(Database)` | 用 **Tag 值** 查询 | 动态 / 数组形 requires / 纯 C      |
| `yield* $.Database`  | 用 **属性名** 读取 | 静态 requires 为**对象**时（推荐） |
| `yield* $[Database]` | 计算属性，键是 Tag | 少用；与调用式等价味道             |

要点：`$.Database` 里的 `Database` 是**属性名字符串**，不是自动引用外面的 Tag 变量。要让它类型安全且与 Tag 对齐，静态依赖应写成**记录**（属性简写）：

```ts
// 推荐：对象形 requires → $ 上长出同名属性（已就绪的 Effect/服务入口）
Plugin.effect(Probe, { Database, Logger }, function*($) {
  const db = yield* $.Database // 已由宿主注入到 $，无需再 yield* Database
  const log = yield* $.Logger
  const extra = yield* $.optional(Cache) // 动态仍用 Tag
  return { ready: true as const }
})
```

`{ Database, Logger }` 即 `{ Database: Database, Logger: Logger }`：Tag **声明一次**；正文只写 `$.Database`。\
宿主在进正文前等齐这些 Tag，并把对应服务挂到 `$` 的同名属性上（实现上可以是 `Effect` 或已解析值再包一层；对外统一 `yield* $.Database`）。

数组形仍支持，但属性式对不上名字，只宜调用式：

```ts
Plugin.effect(Probe, [Database, Logger], function*($) {
  const db = yield* $(Database)
  const log = yield* $(Logger)
})
```

纯动态（无静态列表）：

```ts
Plugin.effect(Probe, function*($) {
  const db = yield* $(Database) // 可能挂起；无 $.Database 除非事后挂载
})
```

后置 `Plugin.requires`：若传入对象，语义同对象形静态列表；数组则只有 `$(Tag)`。

### 双轨

| 轨道              | 写法                                                            | 适用                                         |
| ----------------- | --------------------------------------------------------------- | -------------------------------------------- |
| **B 对象 + 属性** | `effect(tag, { Database }, function*($) { yield* $.Database })` | 稳态主推：等待图完整 + 正文无 Tag 第二次出现 |
| **B 数组 + 调用** | `effect(tag, [Database], function*($) { yield* $(Database) })`  | 与现数组 API 兼容                            |
| **B′ 参数糖**     | `effect(tag, [Database], function*(db) { … })`                  | 可选；与 `$` 分重载                          |
| **C 纯 `$`**      | `effect(tag, function*($) { yield* $(Database) })`              | 无静态列表                                   |

**刻意避免**：`function*($, db, log)` 三混。

---

## 3. `$` API 形状

```ts
interface PluginInject {
  /**
   * Unified read portal for Plugin.service tags.
   * - Already in local/committed view (e.g. satisfied static requires) → return immediately, record touch
   * - Missing → suspend until Registry provides; record waitingFor + touch
   */
  <S>(tag: PluginService<S>): Effect.Effect<S, never, never>
  /** Soft dep: does not block Loading; not in epoch snapshot by default */
  optional: <S>(
    tag: PluginService<S>
  ) => Effect.Effect<Option.Option<S>, never, never>
}

Plugin.effect(Probe, [Database], function*($: PluginInject) {
  const db = yield* $(Database)
  const log = yield* $.optional(Logger)
  const scope = yield* Effect.scope
  yield* Scope.addFinalizer(scope, cleanup)
  return { ready: true as const }
})
```

约定：

- `$` 由 **Instance Loading 宿主**注入，不是全局。
- `$(Tag)` 只接受 **`Plugin.service` 品牌 Tag**。
- 静态已满足的 Tag：`$(Tag)` **仍是合法入口**（快路径读），不要再 `yield* Database` 走 Effect Context 第二通道（新代码禁用双通道，免两套语义）。
- 禁止把 `$` 存到 Instance 生命周期外。
- ambient（`Scope` 等）继续普通 `yield*`，不经 `$`。

**不做**：

- 改造语言级 `using` / `with`
- 定义期干跑 gen
- 从擦除后的 `R` 反推 requirements
- 参数名 `_` 作为推荐 API
- 静态用 args、动态又 `$` 的同一函数混签（B′ 与 C 分开重载）

---

## 4. Instance 生命周期（C 轨道）

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Loading: start_or_depsProgress
  Loading --> SuspendedWait: dollar_hard_miss
  SuspendedWait --> Loading: registry_notify_ready
  Loading --> Active: body_succeeded
  Loading --> Failed: body_error
  Active --> Unloading: committed_dep_lost_or_dispose
  Unloading --> Pending: deps_missing
  Unloading --> Loading: deps_ready_again
  Failed --> Loading: update_retry
```

### 4.1 执行与挂起

1. 进入 Loading：若节点有**静态** `requirements`，先等齐并 `provideService`；否则直接跑正文。
2. 跑正文时提供 `$`（闭包绑当前 Instance + 本轮 touch 缓冲）。
3. `$(Tag)`：
   - Registry 已有 → 记入 `touchedRequired`，返回服务值（走 committed/局部 Context，与现 provideService 一致）。
   - 没有 → 记入 `waitingFor`，Instance 进入 **SuspendedWait**（可归并进 Pending 的一种子状态，实现时二选一，对外调试文案要区分「尚未首次跑完」vs「跑到一半在等」）。
4. Registry `provide` 通知 → 若正等待该 Tag，恢复 Loading，**从断点继续**（同一 Effect 纤维/等价语义；实现可用 Deferred 或显式状态机重入策略——见 §7）。
5. 正文成功 → Active，并做快照（§4.2）。

### 4.2 首次提交快照（epoch 来源）

- **第一轮**成功进入 Active 时：\
  `committedRequirements := touchedRequired`（去重；排除自身 provide tag）。
- 之后热更新 / 卸载只盯 **committed** 集合（Cordis inject 列表的同类物）。
- `$.optional` **默认不进** committed；若未来要「可选也触发 reload」，另开 API（如 `$.watch(Tag)`），本设计不包含。
- 静态 `requires` 与快照：**并集**作为 committed（静态部分开机即可知；`$` 部分首跑补齐）。

```mermaid
sequenceDiagram
  participant Body as PluginBody
  participant Inst as Instance
  participant Reg as Registry

  Inst->>Body: run with dollar
  Body->>Inst: dollar Database
  alt missing
    Inst->>Inst: SuspendedWait Database
    Reg-->>Inst: provide Database
    Inst->>Body: resume
  end
  Body->>Inst: return ok
  Inst->>Inst: commit touchedRequired snapshot
  Note over Inst: later reload keyed by snapshot
```

### 4.3 与现有不变量的关系

| 不变量         | `$` 方案下                                                                       |
| -------------- | -------------------------------------------------------------------------------- |
| Committed view | Active/Unloading 只读快照；首跑完成前尚无完整快照，挂起期间不得对外宣称已 Active |
| L-Unload       | 仍按 committed（+ 静态）依赖方通知                                               |
| Inertia        | 转换中不重入；等待中收到多重 notify 合并                                         |
| 父子级联       | 不变                                                                             |

**相对 Cordis 的有意偏离**（落地时写入 [SEMANTIC-DIVERGENCES.md](./SEMANTIC-DIVERGENCES.md)）：

- 依赖集可在**首次成功运行后**才完全已知（纯 C 轨道）。
- 启动早期等待图可能不完整（只有静态 requires + 当前 `waitingFor`）。

---

## 5. 静态 `requires` 与 `$`（统一读）

**主推荐（B）**：静态列表负责提前等；正文**一律** `function*($)`，用 `$` 读已有 Tag（及 `$.optional`）。

```ts
Plugin.effect(Probe, [Database, Logger], function*($) {
  const db = yield* $(Database)
  const log = yield* $(Logger)
  return { ready: true as const }
})
```

代价：静态路径上 Tag 仍出现两次（列表 + `$`）——换来的是**开机等待图完整** + **取值通道唯一**。若更恨双写、接受首跑后才齐依赖集 → 用纯 C，去掉数组。

**可选糖（B′）**：`function*(db, log)` 位置参数，Tag 只在数组出现一次；与 `$` **分重载**，同一 fn 不混。

```text
effect(tag, fn)              → 纯 C：fn($)
effect(tag, requires, fn)    → 主 B：fn($)  （静态先等，`$` 读）
effect(tag, requires, fnArgs)→ B′ 糖：fn(...services)  （若实现；可二期）
```

`Plugin.requires` 后置：只合并静态等待列表；正文若已是 `fn($)`，取值仍走 `$`。

---

## 6. 图与类型（目标态）

`PluginNode` 概念字段：

```text
requirements: PluginService[]   // 静态声明（可空）
provides: PluginService[]
effect: ...                     // 宿主调用时注入 $（B′ 则预解析 args）
mode: "dollar" | "static-args"  // 实现细节，可不暴露
```

- 新代码：静态用 `effect(tag, requires, fn$)`；动态用纯 C；后置 `Plugin.requires` 仅作列表补丁。
- Plugin Tag **不要**再靠 `yield* Database` 进 Effect `R`；经 `$` 闭包读 Registry/committed。
- 图级 `R` 主要为 ambient。

---

## 7. 实现要点（重做时用 · 现在不写代码）

1. **`$` 闭包**：绑定 `instanceId`、本轮 `touched`/`waiting`、读 Registry/committed 的方式。
2. **挂起策略**（择一，重做时拍板）：
   - **Deferred**：`$(Tag)` 返回的 Effect await Deferred，Registry provide 时 complete；或
   - **状态机重跑**：未就绪则卸载半截 Scope 并 Pending，就绪后**整段正文重跑**（更简单，但 finalizer/半截副作用要极克制）。
   - **推荐先评估 Deferred/单纤维挂起**，更接近「跑到一半再等」；若复杂度过高再退回整段重跑 + 文档约束「`$` 之前禁止副作用」。
3. **快照提交**：仅 `Loading → Active` 成功边写一次 committed；Failed 不提交；重试从空 touched 再来。
4. **调试**：`waitingFor`、`touchedRequired`、`committedRequirements` 可打印。
5. **测试清单**：
   - 纯 C：先 mount 再 provide → 挂起再 Active；snapshot 含 Tag
   - 条件分支：只触及的 Tag 进 snapshot
   - `$.optional` 缺失不阻塞；不进 snapshot
   - 静态 B：无 `$`，参数注入，dispose 清 finalizer
   - L-Unload：provider 撤掉后依赖 Instance 按 snapshot unload
   - 自依赖 Tag 忽略
6. **文档**：改 ARCHITECTURE 对应节；SEMANTIC-DIVERGENCES 加「首跑后才完整 inject 集」。

---

## 8. 迁移顺序（当前任务完成之后）

```mermaid
flowchart LR
  T0["Finish current work"] --> T1["Land design in ARCHITECTURE"]
  T1 --> T2["Implement pure C dollar + suspend"]
  T2 --> T3["Implement pure B static args"]
  T3 --> T4["Deprecate deferred requires dual-write demos"]
  T4 --> T5["Update tests and plugin-gen-demo"]
```

1. 完成你手头任务，本文件只作蓝图。
2. 重做时先落地 **纯 C `$` + 挂起 + 首跑快照**（解决丑与动态）。
3. 再加 **纯 B 参数注入**（稳态主 DX）。
4. 示例/测试从 `.pipe(Plugin.requires)` 迁走；旧 API 可暂留兼容。

---

## 9. 决议摘要

| 项                 | 决议                                                         |
| ------------------ | ------------------------------------------------------------ |
| 句柄名             | `$`                                                          |
| 统一读入口         | `$(Tag)`（已就绪快路径 / 未就绪挂起）                        |
| 动态依赖           | 无静态列表时的 `$(Tag)`                                      |
| 可选依赖           | `$.optional(Tag)`；默认不进 epoch                            |
| 静态依赖           | `requires` / `Plugin.requires` 只负责提前等；正文仍用 `$` 读 |
| 参数糖 B′          | 可选；与 `$` 分重载                                          |
| 干跑探测（主路径） | **否** — 不以执行式 dry-run 作为等待列表唯一来源             |
| 静态自动收集       | **暂不考虑** — 见 §11；若将来做，须建时/定义时一次缓存       |
| JS `using`         | 否                                                           |
| epoch              | 静态 requires ∪ 首次 Active 的 `$` 必选触及集                |
| 实现时机           | **S1+S2 完成之后**再重做 DX；自动收集另议                    |

---

## 10. 目标用户代码对照

**现在（过渡期，可继续用）：**

```ts
Plugin.effect(Probe, function*() {
  const db = yield* Database
  return { ready: true as const }
}).pipe(Plugin.requires([Database]))
```

**目标 · C（纯 `$`）：**

```ts
Plugin.effect(Probe, function*($) {
  const db = yield* $(Database)
  return { ready: true as const }
})
```

**目标 · B（静态等 + `$` 读）：**

```ts
Plugin.effect(Probe, [Database], function*($) {
  const db = yield* $(Database) // 已就绪，只读
  return { ready: true as const }
})
```

**目标 · B′（可选参数糖）：**

```ts
Plugin.effect(Probe, [Database], function*(db) {
  return { ready: true as const }
})
```

---

## 11. 讨论结论：自动依赖收集（暂不落地）

> 记录与 `$` 蓝图相关的后续讨论；**当前不实现**自动收集。S1+S2 继续显式 `requires`。

### 11.1 `$` 解决什么、不解决什么

| 能力                         | `$` 能否单独做到                               |
| ---------------------------- | ---------------------------------------------- |
| 统一读入口、少双写           | 能（尤其对象形 `{ Database }` + `$.Database`） |
| 跑前完整等待列表             | **不能** — 纯 `$(Tag)` 无干跑则定义期无列表    |
| 条件分支并集（if/else 两侧） | **不能**（执行一次只见一条路径）               |

结论：`$` 是**取值与 DX**；**预收集**仍要靠静态声明，或接受首跑发现 / 另做静态扫。

### 11.2 执行式 dry-run 还值不值得？

有 `$` 之后，**受限 dry-run**比裸 `yield*` 探测现实：

- 只认 `$(Tag)` / `$.optional(Tag)`，stub 返回，不必真连 Registry
- 其它 Effect 可禁止或白名单，副作用面更小

但仍有硬伤：

- 控制流只走一支 → 仍可能「找不到另一分支的依赖」
- 动态 Tag（`$(cond ? A : B)`）同样不可靠

若与显式 `requires` **合并**（`waitList = static ∪ dryRunTouches`）：

- 显式列表 = 权威下限（开机图 / L-Unload）
- dry-run = 最多做开发态补漏/告警

**决议**：不以 dry-run 当主路径；主路径保持「显式 requires + `$` 读」。受限 dry-run 仅作将来可选辅工具，不写进首期重做范围。

### 11.3 自动收集若要做：静态扫描

要在**运行前**自动得到尽量完整（含分支并集）的依赖集，可行方向是 **静态分析**，不是再跑一遍 gen：

- 扫正文中的 `$(ConcreteTag)` / `$.Alias` 调用点（含 if/else 两侧字面量）
- 结果写入 `node.requirements`（与显式 requires 取并集）
- 动态/间接调用仍要显式兜底或运行中挂起

### 11.4 对运行时性能的影响

静态收集若做对，**不应影响热路径**：

| 阶段                                 | 开销                       |
| ------------------------------------ | -------------------------- |
| 构建期或 `Plugin.effect` 定义期一次  | 解析/扫一次，结果缓存      |
| 每次 Loading / `$` / notify / unload | **无**额外扫；只读已有数组 |

禁止：每次进入 Loading 重新扫函数体。

工具代价在工程侧（TS Compiler API / bundler 插件；`fn.toString()` 脆弱），不在 Instance 热循环。

### 11.5 三条路对照（备忘）

```text
显式 requires     → 跑前完整、零魔法（现状 + 蓝图主路径）
$ 首跑快照 / 挂起 → 跑中发现，分支自然，跑前图不完整
静态扫描          → 跑前自动 + 可盖分支字面量；工具链成本；暂不考虑
执行 dry-run      → 有 $ 时更可控，仍盖不全分支；不当主路径
```

**当前产品选择**：不做自动收集；先 S1+S2 显式 requires；之后按本文重做 `$` DX；静态扫 / 辅 dry-run 留待明确需要时再开议题。
