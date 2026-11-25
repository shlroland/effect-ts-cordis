# 修复交接单 · 2026-11-25

审查基线为本地 `main` 的 `bb0d8ef`。接手时先核对 HEAD 和工作区，保留已有 `.gitignore` 修改。以下数字是基线快照。本次审查覆盖公共入口和生命周期热点，仓库其余模块仍可另行审查。

第 1–3 项于 `17cff9f` 的干净工作区开始（没有待保留的 `.gitignore` 差异），2026-11-26 回填。

## 先恢复检查，再修两个已复现的问题

- [x] **1. 定位统一检查退出 2 的原因。** `bun test` 得到 256 pass / 73 skip / 0 fail。`bun test test/compat/cordis` 得到 89 pass / 73 skip / 0 fail。`bun run check` 通过 lint 后停在 `check-types`。单独执行 `bun run check-types`，保留完整诊断与命令自身退出码。`src/bridge/internal/pluginEntry.ts` 159、160、171、181、238、247 行附近的 TS35/TS36 是 warning，和退出码的因果关系尚待确认。验收时整条 `bun run check` 应执行到测试并返回 0。另行检查插件入口可恢复错误是否应有可区分的标签，并保留原始 cause。

  结果：退出 2 是 tsc 的 `DiagnosticsPresent_OutputsGenerated`。effect-language-service 默认 `ignoreEffectWarningsInTscExitCode: false`，warning 会计入退出码；`ignoreEffectSuggestionsInTscExitCode` 默认 true，所以 TS5 / TS32 / TS47 的 message 只打印、不导致退出 2。当时唯一的 warning 就是插件入口 catch 返回全局 `Error` 的 TS35/TS36。可恢复错误应有独立标签：`PluginEntryFailed` 放入 Effect 失败通道和 sticky error，`message` 保留原文，`cause` 保留原始抛出值。测试：`Fiber > tags a failed plugin entry with its original cause`，`Fiber > tags a rejected plugin entry with its original cause`。`bun run check` 退出 0；check-types 不再报这两处 warning，suggestion 仍在。全量 `bun test`：261 pass / 73 skip / 0 fail。

- [x] **2. 同实例更新重叠，`inertia` 提前清除。** 从 `src/bridge/internal/fiberMount.ts` 的 `reloadCordisMount` 和清理 `inertia` 的 `finally` 入手。用手动放行的 Promise 阻塞 `update(A)` 的 apply，再发起 `update(B)`。基线中两次 apply 可以重叠，A 完成时 B 仍在运行，`inertia` 却已被清空。通过公开入口补回归测试。验收要求峰值并发为 1，最终配置为 B，`fiber.await()` 在 B 完成后才返回。串行协调留在 bridge，生命周期仍由 Instance 管理。

  结果：`reloadCordisMount` 先等待当前 inertia，并只在自己仍是当前 inertia 时清除。测试：`Fiber > serializes overlapping updates on one instance`（`root.use` / `fiber.update` / `fiber.await`）。修复前失败：A 还阻塞时 `seen` 已是 `["init", "A", "B"]`。修复后峰值并发为 1，最终配置为 B，`await` 在 B 完成后才返回。包含在上面的 `bun run check` 退出 0 中。

- [x] **3. 一个 disposer 失败会跳过同组后续清理。** 检查 `src/bridge/internal/core/effect.ts` 第 68–99 行。通过生成器依次注册 A、B，关闭 Scope，让后注册的 B 抛错。基线只调用了 B，已移出追踪的 A 无法通过再次调用 wrapper 补做。分别覆盖同步抛错和异步拒绝。两种情况均应按 `[B, A]` 执行，各执行一次，关闭结果仍可观察到 B 的失败。再次手动调用 wrapper 后记录应保持不变。

  结果：`runLIFO` 在单个 disposer 失败后继续执行其余清理，并把第一个失败留在 Scope 关闭结果里。测试：`ctx.effect (V1) > scope close still runs earlier disposers when a later one throws`，`ctx.effect (V1) > scope close still runs earlier disposers when a later one rejects`。修复前两者都只得到 `["B"]`。修复后均为 `["B", "A"]`，各一次；关闭失败的 message 是 `B failed`；再次调用 wrapper 后记录不变。包含在上面的 `bun run check` 退出 0 中。

## 后续兼容工作

- [ ] **4. 更新与替换。** 优先完成 H2 的并发等待、inertia 锁、配置校验与 `fiber.leak`，再做 H3 的组件替换和 Runtime fiber 列表。基线 `fiber.spec.ts` 跳过 14 项，`update.spec.ts` 跳过 8 项，`replace.spec.ts` 跳过 16 项。逐项启用对应行为测试并记录结果。具体范围见 [ADR 0002](adr/0002-cordis-hot-reload-h1.md)。
- [ ] **5. 卸载与依赖恢复。** `service-dispose.spec.ts` 尚有 4 项跳过，涉及并发卸载、清理日志和原位替换后依赖方重新加载。验收同时核对 L-Unload 顺序及消费者重新加载后的依赖视图。logger、decorator、setup 中途取消等其他缺口均从[完整兼容矩阵](../test/compat/cordis/STATUS.md)跟踪，先对照[已知语义差异](SEMANTIC-DIVERGENCES.md)判定归属。

## 架构和文档待办

- [ ] **6. 原生与 Cordis 的重试策略。** `src/engine/Instance/internal/supervise.ts` 第 158 行附近识别 Cordis sticky failure。先分别用行为测试确认原生 Failed 实例的恢复规则，以及 Cordis apply 失败在 Registry 刷新后仍等待显式 update/restart 的规则。再评估策略归属，保留 [ADR 0001](adr/0001-effect-first-over-cordis-parity.md) 的 Effect-first 内核和 ADR 0002 的 bridge 职责。此项是设计风险，当前审查未确认新的运行时故障。
- [ ] **7. 原生插件上手路径与公开导出。** README 仍以脚手架和发布说明开头。增加可运行的原生插件示例，展示依赖、`App.launch` 和 Scope 退出，再给 Cordis 插件接入示例。以消费者身份验证两个示例使用的导入路径，对照 `package.json` 的通配导出说明哪些路径承诺稳定。调整导出前核对已有调用者。
- [ ] **8. 修正进度描述。** 兼容矩阵表格已记录 H1 基础 `update/restart` 通过，底部建议顺序仍容易读成两者完全待做。写明未覆盖的并发行为，随对应测试更新计数。

接手时先读 [AGENTS.md](../AGENTS.md) 与 [CONTEXT.md](../CONTEXT.md)。建议用 `effect-ts` 核对 v4 习惯，用 `tdd` 固定第 2、3 项回归。每项完成后记录触发它的测试名称、运行命令和结果，便于独立复核。
