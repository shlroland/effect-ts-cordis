# ETSC 依赖升级记录

2026-12-20 · 版本取自工作区清单、[锁文件](../bun.lock)、`bun outdated --recursive` 和 npm 发布标签。候选版本是本次核对的快照，实施前再确认。各项可独立决定。

## 例行更新

[Dependabot 配置](../.github/dependabot.yml)进入默认分支后，每周一北京时间 09:00 检查根 Bun 工作区和 GitHub Actions。Bun 依赖发布满 3 天后才纳入例行更新。两类更新最多分别保留 4 个和 2 个打开的 PR。由维护者检查 [CI](../.github/workflows/check.yml) 结果后合并。

- Effect 运行时和适配器一起更新，TypeScript 和 `@effect/tsgo` 另成一组。审查时确认各库的 Effect peer 最低版本仍符合实际需要。
- Bun 运行时和 `@types/bun` 手动同步。DSH 需要同步上游源码提交、PTY 补丁及投影层的 Zod 版本。根任务按包名跳过 Zod，也会跳过 MCP 工具的 Zod 例行更新。
- 工作区外的 DSH 安装目录、Web 示例的 Playwright 和 dprint WASM 插件继续手动检查。更新 Playwright 时同步示例 README 和中英文文档。

**锁文件检查。** 用 Bun 1.4.2 重放 ACP SDK 升级时，锁文件丢失了全部 `libc` 和 `hasInstallScript` 字段，Bun 1.5.0 冻结安装仍能通过。CI 在 Dependabot PR 中检查这两类字段是否仍存在。若检查失败，在 PR 分支从对应的基线提交恢复 `bun.lock`，保留清单改动，用项目指定的 Bun 运行 `bun install --lockfile-only --ignore-scripts`。如果 PR 只改了锁文件，先记下目标版本，再从基线用 `bun update <包名>` 重做更新。核对实际版本和差异后重新运行 CI。

## DSH RC

DSH 只跟进 RC 通道，继续由维护者统一升级。用 `npm view @deepseek-ai/dsh-agent dist-tags --json` 查看 `next`，只接受高于当前基线的 `X.Y.Z-rc.N`。如果标签指向其他通道或尚无更新的 RC，保留当前版本。清单中使用精确版本，避免浮动标签或版本范围。

1. 确认所需包都已发布同一个 RC，同步混合运行时、独立安装清单、Web Demo、示例安装命令和中英文文档。更新根锁文件，核对投影层的 Zod 版本。
2. 从上游 `dsh-vX.Y.Z-rc.N` 标签取得提交 SHA，同步 [CI](../.github/workflows/check.yml) 和[本地对照](../test/compat/dsh/dsh-host.ts)。从该提交复制 Base fixture，更新来源说明和 PTY 补丁引用，验证补丁仍能应用。
3. 运行 `bun run check` 和[源码对照测试](DSH-BRIDGE-PLAN.md#本地复跑与-ci)，复测 SDK、Headless、ACP、PTY 和 Web 示例。

## 已升级的 Effect 生态

`effect`、`@effect/platform-bun`、`@effect/platform-node-shared` 和 `@effect/ai-openai` 从 4.1.4 升至 4.2.1。升级 Effect 时保留了 `@effect/language-service@0.87.5`，随后在 TypeScript 7 迁移中换成 `@effect/tsgo@0.79.0`。Bun 适配器要求 `effect ^4.2.1`，因此 loader 和 app-boot 同步提高最低版本。其他库保留 `^4.1.4` 的 peer 范围。

- 本机 Bun 1.5.0 下，冻结锁文件安装、lint、类型检查和独立消费端打包验证通过。
- 临时副本首次试升时 1041 项通过、14 项跳过。实际工作区运行 `bun run check` 时 1034 项通过、14 项跳过、7 项超时。涉及工作区加载、搜索、DSH 工具审批、会话持久化和模块缓存。
- 这 7 项按默认设置集中重跑仍有 2 项超时。仅为本次复跑设置 `bun test --timeout 30000` 后 7 项均通过。仓库默认超时未改，尚未验证默认设置下全量一次通过，也未完成固定上游源码的 DSH 对照。现有结果不足以归因于 Bun 或 Effect。

新能力的适用场景、实验与待决问题见 [Effect 4.2 应用评估](EFFECT-4.2-PLAN.md)，包含运行时诊断、宿主 RPC、工具输出与 MCP、子进程退出状态、Effect UI 和路径过滤。

## 已升级的 Bun 1.5.0 与类型声明

[根清单](../package.json)的 `packageManager` 固定为 `bun@1.5.0`，`@types/bun` 同步固定为 1.5.0。[mise](../mise.toml)、[检查流程](../.github/workflows/check.yml)、[发布流程](../.github/workflows/publish.yml)和 [Nix 开发环境](../flake.nix)读取同一份版本声明。已发布库的最低运行时要求保持不变。

- 本机 mise 的 1.4.4 目录曾包含 1.5.0 二进制。已分开安装并核对实际版本。以后用 `mise install bun` 安装项目指定版本，避免在 mise 目录中执行 `bun upgrade`。
- 新终端和 `mise exec -- bun` 均选择 1.5.0。全新副本冻结安装通过。用 1.4.4 分别执行根目录安装、`bun run check` 和 `bun test`，[版本检查](../scripts/CheckBun.ts)均报出预期版本与实际版本。跳过生命周期脚本会绕过安装检查。
- 在启用版本校验前，用同一份 Effect 4.2.1 代码对照上述 7 项。高负载下两版都出现相同的 6 项超时。这组数据不能用来判断版本间性能差异，未调整仓库默认测试超时。
- 升级后 lint 和类型检查通过。`bun test --timeout 30000` 全量运行 1055 项，1032 项通过、14 项跳过、9 项失败。失败项涉及搜索、插件启动、子进程、模块加载和服务清理顺序。9 项分批复跑均通过，其中搜索用例在第二次复跑时通过。尚未验证全量一次通过。
- Nix 开发环境已验证求值和启动脚本选用的 Bun 版本。固定版本的 DSH 上游依赖下载多次超时，未完成上游对照测试。

[Bun 1.5 发布说明](https://bun.com/blog/bun-v1.5)中的原生编译可在[宿主分发调研](AGENT-HOST-RPC.md)中另行验证，重点观察动态插件加载与启动成本。

## dprint、Lefthook 和 Zod（2026-12-21）

- [dprint 0.64.3 → 0.67.1](https://github.com/dprint/dprint/releases/tag/0.67.1)。保留现有格式配置及三个 WASM 插件版本。全新副本冻结安装与 `bun run lint` 通过。
- [Lefthook 2.2.2 → 2.3.3](https://github.com/evilmartians/lefthook/releases/tag/v2.3.3)。在临时 Git 仓库中用带空格的文件名验证了部分暂存、Bun Lint 自动修复、dprint 格式化和违规拦截。本仓库使用默认钩子路径。若本地显式设置了 `core.hooksPath`，新版默认会拒绝安装钩子，应先核对路径。
- 暂缓混合运行时示例的 [Zod 4.6.7](https://github.com/colinhacks/zod/releases/tag/v4.6.7) 升级。试升时混合运行时和远程工具的 7 项测试均通过，但根项目类型检查耗尽默认约 4 GiB 的 Node 堆。临时提高到 6 GiB 后运行超过 3 分钟仍未完成，已停止。仓库未提高内存限制。
- [示例](../examples/mixed-runtime/Run.ts)把 `z.number()` 传给 `@deepseek-ai/dsh-session-projection` 的 `stateSchema`，后者固定依赖 Zod 4.6.6。将示例恢复到同一版本，MCP 工具继续用 4.6.7。保留新版 dprint 和 Lefthook 后，默认内存设置下的 `bun run check-types` 通过，混合运行时和远程工具的 7 项测试再次通过。下次升级 DSH 时一起复核两端类型和检查成本。

## 文档站补丁（2026-12-21）

[文档站](../packages/docs/package.json)保持 Fumadocs 16，Core 和 UI 从 16.20.1 升至 16.20.6，MDX 保持 15.6.6。Vite 从 8.4.2 升至 8.4.4，srvx 从 1.0.8 升至 1.0.11，`@types/react` 从 19.3.3 升至 19.3.4。文档站和 [effect-oxc](../packages/effect-oxc/package.json) 的 `@types/node` 同步从 26.6.6 升至 26.6.12。

- 使用同一份工作区源码和提交标识 `801b00a` 对照。两个独立副本的冻结安装和文档站类型检查均通过。两版首次按 CI 配置构建时均超过 Nitro 等待 Wrangler 启动的 10 秒上限。新版首次启用缓存重试时还出现一次预渲染连接重置。
- 在两个副本中使用相同的临时环境变量重跑 `bun run docs:build`。设置 `NODE_COMPILE_CACHE` 指向临时目录，预先运行本机已安装的 `npx wrangler --version`，启用 `npm_config_offline=true`、`WRANGLER_LOG=error` 和 `BUN_CONFIG_MAX_HTTP_REQUESTS=4`。两版构建均返回 0，预览子进程关闭时 Nitro 均记录 143。未修改仓库的构建配置或超时。
- 两版各生成 100 页，逐页比对路径、标题、链接目标集合和代码块数量均一致，共 442 个代码块。通过 Miniflare 向两版生成的 Worker 请求 `/api/search`，英文 `Quick start` 和中文「快速开始」的首条结果分别指向对应语言的快速开始页。英文连写 `quickstart` 在两版的前 10 条中均未命中该页。

工作区复验也遇到默认启动超时。以下命令在本机完成构建并生成相同的 100 个页面。先执行冻结安装，保证离线运行时使用项目内的 Wrangler。环境变量仅作用于子 Shell。

```sh
mise exec -- bun install --frozen-lockfile
(
  export NODE_COMPILE_CACHE="$(mktemp -d)"
  export npm_config_offline=true WRANGLER_SEND_METRICS=false WRANGLER_LOG=error
  export BUN_CONFIG_MAX_HTTP_REQUESTS=4 CI=true NITRO_PRESET=cloudflare_module
  export DOCS_COMMIT_SHA="$(git rev-parse HEAD)"
  (cd packages/docs && npx wrangler --version) && mise exec -- bun run docs:build
)
```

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

## Effect Lint 规则与 TanStack（2026-12-21）

- [effect-oxc](../packages/effect-oxc/package.json) 的 `@oxlint/plugins` 从 1.94.0 升至 1.98.0，清单范围从 `^1.93.0` 调整为 `^1.98.0`。继续由 Bun Lint 执行规则。隔离样例触发全部 5 条 Effect 规则，自动修复将相对导入的扩展名改为 `.ts`，并将 BigInt 字面量改为构造函数调用。
- [文档站](../packages/docs/package.json) 的 TanStack Router 从 1.170.46 升至 1.171.0，Start 从 1.169.5 升至 1.170.1。冻结安装和两个子项目的类型检查均通过。重新生成的路由文件与升级前一致。
- 首次构建仍超过 Nitro 等待 Wrangler 启动的 10 秒上限。仅在隔离副本中临时将上限延长至 45 秒，设置 `BUN_CONFIG_MAX_HTTP_REQUESTS=2` 后构建返回 0。关闭预览进程时仍记录 143。与升级前的本地构建产物相比，100 页的路径、标题、链接目标集合（忽略提交标识）和代码块数量均一致，共 442 个代码块。通过 Miniflare 请求新 Worker 的 `/api/search`，英文 `Quick start` 和中文「快速开始」的首条结果均为对应语言的快速开始页。仓库构建配置未改。

## 文档站 Wrangler 和 Nitro（2026-12-21）

- [文档站](../packages/docs/package.json)先将 Wrangler 从 4.172.1 升至 4.176.0，再将 Nitro 从 3.0.261103-rc 升至 3.0.261211-rc。两步均通过冻结安装和文档站类型检查。
- 在隔离副本中使用 Bun 1.5.0、Node 24 和 `cloudflare_module` 预设。启用 Node 编译缓存，预热本地 Wrangler，使用离线 npm 和 `BUN_CONFIG_MAX_HTTP_REQUESTS=2`。仅升级 Wrangler 时，预览服务在 Nitro 默认的 10 秒内启动，构建返回 0 并生成 100 页。旧版 Nitro 关闭预览进程时仍记录 143。
- 升级 Nitro 后，首次构建等待端口超时，随后 Wrangler 才报告就绪。相同配置重试成功，生成 100 页。预览进程退出时仍记录 143，构建命令返回 0。未修改 Nitro 的等待上限。
- 去掉上述本地优化，按 [CI](../.github/workflows/check.yml) 的构建环境在本机复测。TanStack 默认按 CPU 数并发抓取，本机为 12。两次构建都在 Wrangler 重载静态资源时遇到 `ECONNRESET`。将[文档预渲染并发数](../packages/docs/vite.config.ts)限制为 2 后，三次构建中两次生成全部 100 页，另一次在抓取前等待端口超时。并发限制只影响构建期间的页面抓取。
- 两个版本组合的路由文件均未变化。与升级前的本地产物相比，100 页的路径、标题、链接目标集合（忽略提交标识）和每页代码块数量均一致，共 442 个代码块。两版 Worker 的 Miniflare 搜索测试均通过，中英文首条结果分别为 `/docs/quickstart` 和 `/zh/docs/quickstart`。最终版本的 `wrangler deploy --dry-run` 通过，未部署。

## GitHub Actions 和 Playwright（2026-12-21）

- [检查](../.github/workflows/check.yml)、[CodeQL](../.github/workflows/codeql.yml) 和[发布](../.github/workflows/publish.yml)工作流继续按主版本引用 Action。`actions/checkout`、`actions/setup-node` 从 v4 升至 v7，`actions/cache` 从 v4 升至 v6，`jdx/mise-action` 从 v2 升至 v5。保留 Node 24、现有缓存键和 DSH 对照提交。三个工作流通过 actionlint 1.7.12，9 处调用的参数与对应版本的 `action.yml` 一致。未触发远程工作流。
- [DSH Web 示例](../examples/dsh-web/demo/package.json)的 `playwright-core` 从 1.61.1 升至 1.66.1，README 和中英文安装说明同步更新。示例在根工作区之外，使用 `bun run demo:dsh:install` 独立安装。在 Node 24 和本地 Chrome 下运行 `bun test/compat/dsh/web.ts examples/dsh-web/demo/package.json --demo` 通过，覆盖插件刷新、Standard 工具、Shell 结果、模型回复和历史记录。

## dprint 插件升级（2026-12-21）

使用 dprint 0.67.1 在隔离副本中分别替换 [WASM 插件](https://plugins.dprint.dev/info.json)，比对 681 个文件格式化前后的内容，再执行 `dprint check`。下表记录试升时的格式差异。

| 插件       | 原版本 | 试升版本 | 格式变化                                                       |
| ---------- | ------ | -------- | -------------------------------------------------------------- |
| Markdown   | 0.20.0 | 0.31.1   | 0 个文件                                                       |
| JSON       | 0.21.1 | 0.28.3   | 27 个 package.json，涉及顶层字段和依赖排序。解析后值相同       |
| TypeScript | 0.93.4 | 0.104.2  | 29 个 TS 文件和 4 个 Markdown 文件，涉及换行、导入顺序和代码块 |

- **已升级 Markdown 和 JSON。** [仓库配置](../dprint.json)采用 Markdown 0.31.1 和 JSON 0.28.3。将 [`packageJson.applyConventions`](https://dprint.dev/plugins/json/config/#packagejsonapplyconventions) 设为 `false`，保留原有清单顺序。两个插件一起试升后 681 个文件均无格式变化。
- **已升级 TypeScript 插件。** 从 0.93.4 升至 0.104.2，同时将 `semiColons` 改为 `semicolons`，保留 `"asi"`。新旧插件均拒绝对方的配置键。TypeScript 编译器仍为 7.1.2。
- **Effect 示例统一保留 `yield*`。** 在旧版插件下给[架构文档](ARCHITECTURE.md)和[上下文预算研究](CONTEXT-BUDGET-RESEARCH.md)的 5 个代码块补上 `Effect.gen`，修复 6 处多余空格。随后补全[模型目录示例](MODEL-CAPABILITIES-RESEARCH.md)及 [agent-headless](../packages/agent-headless/README.md)、[agent-permissions](../packages/agent-permissions/README.md)、[agent-runtime](../packages/agent-runtime/README.md) 中的生成器上下文。新旧插件均保留这 4 个代码块内的 11 处 `yield*`。

### TypeScript 插件配置复验

- 保持 Markdown 代码块格式化开启。全局关闭算术运算符两侧空格会影响 147 个文件，还会让片段里的星号紧贴后面的表达式。调整参数和数组换行选项也未减少受影响的 TS 文件数。
- 旧版检查通过后切换新版，681 个文件中仅 29 个 TS 文件需要格式化。逐文件比较 Bun 在 `minifyWhitespace` 下的转译结果，输出一致。[supervise.ts](../packages/core/src/engine/Instance/internal/supervise.ts) 中同一模块的类型导入移到值导入之前。对齐这两行后，29 个文件的 TypeScript 语法树结构与叶节点文本一致。
- `bun run lint` 和 `bun run check-types` 通过。`bun run test` 使用默认超时，1041 项通过、14 项跳过、0 项失败。跳过项涉及未配置的 DSH 对照环境和 Cordis 内部行为。

## ACP SDK（2026-12-21）

[根项目](../package.json)的开发依赖 `@agentclientprotocol/sdk` 从 1.4.0 升至 2.15.0，锁文件只更新该包。默认入口仍使用稳定的 ACP v1 协议，`PROTOCOL_VERSION` 为 1。[兼容性测试](../test/compat/dsh/acp.ts)无需修改。

冻结安装和根项目类型检查通过。按 [DSH ACP 示例](../examples/dsh-acp/README.md)单独安装 `dsh-base` 和 `dsh-acp-app` 0.2.3-alpha.4，使用本地模拟模型和真实 DSH 子进程，验证了初始化、工具调用与流式消息、重启后恢复会话、取消请求和关闭标准输入后正常退出。

## DeepSeek Harness 0.3.0-rc.4（2026-12-21）

从 `0.2.3-alpha.4` 升级到 [`0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4)。示例依赖使用精确版本，[CI 和本地对照](DSH-BRIDGE-PLAN.md)固定到 `22a53e17f6b4c38096bfa655da76c46f2f9887b3`。更新了上游 Base fixture 和 PTY 补丁文件名，补丁内容保持不变。投影注册仍使用与 DSH 一致的 Zod 4.6.6。

- 混合运行时在投影服务前加载 `dsh-session-data-persisted`，创建和分叉会话时显式绑定该服务。DSH Agent 示例通过 `agents.create` 获取句柄，退出作用域时释放。
- Web 新增 Chat 预设。Bun 示例禁用会导入 Node PTC 的自动电脑操作模块。Node Demo 保留该功能默认关闭的行为。
- 更新外部安装目录时，重新复制对应清单和 [PTY 补丁](../examples/dsh-sdk-minimal/install/patches)，按各示例 README 重新安装。

本地 `bun run check` 通过，1042 项通过、14 项跳过。另用 Node 24.22.3 和 pnpm 11.28.5 冻结安装上游依赖，13 项源码对照及双宿主冒烟测试均通过。使用本地模拟模型验证 Headless、ACP、SDK、SDK Minimal 和三种 Web 启动方式，macOS 上的 Bun PTY 测试通过。

## 已迁移到 Bun Lint（2026-12-21）

根目录的 `lint`、`lint-fix` 和 [Lefthook](../lefthook.yml) 已改用 [Bun Lint](https://bun.com/docs/lint)。移除独立的 Oxlint CLI 和根目录重复的类型依赖，保留 [Oxlint 配置](../.oxlintrc.json)、[Effect 插件](../packages/effect-oxc/src/oxlint/index.ts)及插件自己的 `@oxlint/plugins`。dprint 继续负责格式化。

- `bun run lint` 先检查 `packages` 和 `test`，再执行 `dprint check`。单独检查文件用 `bun lint --no-script path/to/file.ts`，避免命中同名项目脚本。Bun 1.4.4 会把该命令转回项目脚本，已验证 `prelint` 能在递归前拦截。
- `bun lint --no-script --doctor packages test` 报告 422 个文件、136 条原生规则、5 条 JavaScript 规则。25 条规则需要类型信息，沿用此前配置，未启用 `--type-aware`。
- 在全新副本中验证冻结安装、`bun run lint` 和 `bun run lint-fix`。故意违反 5 条 Effect 规则和 `no-console` 的样例报出与 Oxlint 1.94.0 相同的 6 项问题。自动修复将相对导入的扩展名改为 `.ts`，并改写 BigInt 字面量。其余 4 项继续阻止检查通过。
- 临时 Git 仓库实测部分暂存，Lefthook 先自动修复再用 dprint 格式化，未暂存的改动保留在工作区。将违规代码暂存后，提交按预期被拦截。
- 取消 Oxlint CLI 1.98.0 升级。此前试升报告了 [Cleanup](../packages/core/src/engine/Instance/internal/current.ts) 的两个字段和 [Context](../packages/core/src/bridge/index.ts) 的声明合并问题，尚未确认是否误报。
- [bun fmt](https://bun.com/docs/format) 支持现有文件类型，使用 Prettier 风格。将 `dprint output-file-paths` 列出的 680 个文件传给 `bun fmt --list-different --print-width 120 --no-semi --trailing-comma none --arrow-parens always --end-of-line lf`，406 个文件有差异，包括 367 个 TS、3 个 TSX、1 个 JS、19 个 JSON 和 16 个 Markdown。若决定统一格式，单独提交全仓格式化变更。

## Fumadocs 17 和 MDX 16（2026-12-21）

[文档站](../packages/docs/package.json)的 Core 和 UI 从 16.20.6 升至 17.0.3，MDX 从 15.6.6 升至 16.1.6。[Fumadocs 17](https://preview.fumadocs.dev/blog/v17) 默认使用 Base UI 和 Highlights。移除了旧弹窗组件的滚动锁定样式，保留页面滚动条预留空间。

- [文档源](../packages/docs/src/lib/source.ts)使用 [MDX 16](https://preview.fumadocs.dev/blog/mdx-v16) 默认的按需加载。[文档路由](../packages/docs/src/routes/{-$lang}/docs/$.tsx)通过 `docs.client()` 预加载正文和目录，标题与描述取自服务端加载结果。
- 在隔离副本中以 `e5183f4` 为升级前基线。两版生成的 100 页路径、语言、标题、描述、标题锚点、链接目标集合和 442 个代码块的文本均一致。生成的路由文件未变。
- 本地 Chrome 验证了搜索跳转、英文切换到中文、浅色与深色代码高亮、移动端侧栏和中文搜索。中英文搜索 API、6 条旧链接重定向和两种语言下的 404 均通过。
- 按 Chrome 独立会话首次请求的 JS 文件逐个 gzip 估算，首页增加约 1.9 KiB，英文和中文快速开始页分别增加约 3.4 KiB 和 3.5 KiB。全站 JS 分块的 gzip 总量增加约 5.5%。Vite 提示入口分块压缩前约 572 kB，超过 500 kB 的提示阈值。
- 冻结安装、Lint、根项目和文档站类型检查、6 项架构测试及 `wrangler deploy --dry-run` 通过。旧版试升曾遇到预览启动超时和连接重置。本次在本机按 CI 环境构建未修改 Nitro 的等待时间，成功生成全部页面。关闭预览进程仍记录 143，构建命令返回 0。未部署。
