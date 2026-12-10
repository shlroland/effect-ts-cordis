# Cordis 与 DSH 学习站内容规划

## 定位与范围

这个项目是通过 Effect v4 重建 Cordis 机制、理解 DSH 架构的学习项目。站点记录可运行的实现、对照实验和设计取舍。读者首先是项目作者，其次是想通过实现理解插件系统与 Agent runtime 的 TypeScript 开发者。

本轮交付是信息架构和写作计划，不是完整教程集，也不表示下列实验已经实现。内容优先级由学习依赖和仓库证据决定，不按关键词数量或发文频率决定。

本地核对基线为 `4c0fe62` 加当前工作区。查阅 DSH 官方文档的日期为 2026-12-09。当前站点已使用 Fumadocs、TanStack Start 和 Vite，后续不按最初的 Next.js 骨架规划。

## 三个一级入口

### 使用文档 `/docs`

回答“当前项目能做什么，我怎样使用”。以当前公开接口为准，每篇给出环境要求、步骤、结果和限制。

- 项目定位、已实现范围、与 Cordis/DSH 的关系。
- 安装与第一个原生插件。
- 服务声明、显式依赖、插件图组合与启动。
- 获取和清理资源、观察等待与加载失败。
- realm 隔离、配置片段、事件监听与调度。
- Cordis 插件接入与混合宿主。
- Profile 宿主的包清单、补丁层与插件工厂。
- 示例索引、兼容范围、故障排查、开发与验证命令。

兼容页必须说明“哪个上游版本、哪个插件或场景、由什么测试验证”。能跑部分插件不等于支持整个 DSH 产品。

### API 与实现 `/reference`

回答“这个接口的契约是什么，以及仓库在哪里实现它”。API 页保持可查阅，长篇推导放到博客。

建议分组：

- 原生 API：`Plugin`、`App`、`Instance`、`Registry`、`EngineContext`、`Events`、`ServiceConfig`。
- Cordis bridge：`Context`、`Service`、插件挂载句柄、事件方法、`effect`、`provide`/`set`、兼容状态。
- Profile host：`readProfileLayers`、补丁解码与合并、包解析、`loadProfile`、`layer`、错误类型。
- 实现索引：依赖监督、服务绑定、加载/卸载、事件分发、兼容入口到内核的调用路径。

每个 API 条目固定包含：导入路径；类型签名；输入与返回值；错误；所需服务与 Scope；生命周期行为；最小示例；实现位置；行为测试；相关教学文章。内部实现可以链接，但必须标为内部接口。

例如 `Plugin.effect` 页讲如何创建提供服务的节点，不展开整套状态机；`Registry` 页讲绑定、realm、撤回与查找契约，再链接“消费者为什么必须先卸载”的推导文章。

### 教学博客 `/blog`

回答“遇到了什么问题，为什么选择这个机制，怎样验证”。按系列组织，也允许按问题独立阅读。下面每个选题是一篇候选文章，不是空页面占位。

## 官方文档给出的学习顺序

DSH 的 [Cordis tutorial][tutorial] 依次安排插件、生命周期、服务、事件、配置、组合与 HMR，最后进入 Harness。它把可运行教程和 API 查询分开。这可以成为本站前半段的教学顺序。

[Architecture][architecture] 继续拆分 profile/bundle、应用启动、核心服务、事件、turn flow、Session log 和 capability seams。本站后半段应按这些职责学习，而不是把 Agent 实现写成一个包含所有能力的循环。

[Core][core] 区分 `Agent` 接口/注册表和 `AgentLoop` 驱动；[生命周期文档][agent-lifecycle] 区分持久 Session 事件和运行中的 Agent 控制事件；[工具流水线][tool-pipeline] 给出了工具执行的阶段。这些分别对应 Agent 专题的接口、状态和执行教学。

官方文档用于理解 DSH 的机制，本仓库的行为仍以本地源码和测试为准。例如不能把 DSH Cordis 的 `serial` 短路语义直接写进原生 `Events.serial` 的说明。

## 系列一：为插件运行时学习 Effect

目标是学会本项目真正需要的 Effect 基础，并解释机制带来的收益和成本。无需先写一本 Effect 全模块教程。

1. **从 Promise 到 `Effect<A, E, R>`。** 用同一个初始化失败例子解释结果、错误和服务需求。区分 Effect 值、执行和应用边界。
2. **`Effect.gen` 如何组织计算。** 解释 generator、`yield*` 和运行器的分工。教学版运行器与 Effect 实际源码分别标明，不能把简化模型称为完整实现。
3. **Context 和 Layer 如何提供依赖。** 从稳定依赖图开始，说明类型中的 `R` 不会自动变成运行时等待列表，再引出 `Plugin.requires`。
4. **用 Scope 登记和执行清理。** 对比手写 disposer 链与 `acquireRelease`/`addFinalizer`，验证正常结束、初始化失败和中断时的清理。
5. **Fiber 与结构化并发。** 观察后台任务如何随所有者结束，讨论 Promise/AbortSignal 桥接的边界。
6. **Ref 与状态通知。** 用插件状态变化解释状态存储、订阅和监督循环，说明为何不能用轮询或任意共享变量替代所有权。
7. **Schema 与类型化错误。** 在配置、外部工具参数和宿主输入边界解析数据，区分业务失败、缺陷和中断。
8. **Stream 与 Queue 何时进入运行时。** 以模型流和 inbox 为后续实验，解释背压、取消和结束信号；依当前 Effect v4 源码核实具体 API。

每篇都需回答“Effect 替我们承担了什么”。Scope 承担清理登记与执行；动态依赖监督和卸载顺序仍是本项目的工作。没有登记的副作用不会自动撤销。

## 系列二：用 Effect 实现 Cordis 的核心语义

1. **先定义 Plugin、Instance、Registry。** 区分定义、挂载后的实例和服务绑定；Instance 不叫 Fiber。
2. **为什么服务绑定需要身份。** 同名服务替换后，旧 finalizer 只能撤回自己的那次注册。
3. **从显式依赖到插件图。** 讲 `service`、`effect`、`gen`、`requires`、`provide`、`merge`，以及值级依赖与类型依赖的关系。
4. **等待、激活、失败与恢复。** 推导 Instance 状态机，以缺失依赖、加载失败和服务恢复为例。
5. **为什么消费者先卸载。** 讲 L-Unload、committed view 和清理期间仍能访问旧服务。
6. **转换进行中又收到更新怎么办。** 讲 inertia、监督循环和目标变化，展示一个可复现时序。
7. **realm 与配置拦截。** 区分服务选择与配置浅合并，讨论兄弟上下文的隔离。
8. **事件调度是契约。** 分别验证 emit、parallel、serial、bail、waterfall；原生与 Cordis 门面的差异单列。

证据起点为 `packages/core/src/engine`、`test/engine` 和 `examples/native-plugin-lifecycle.ts`。

## 系列三：桥接原版 DSH

1. **我们到底在替换哪一层。** 明确 DSH 携带的 Cordis 版本、插件源码、宿主与 Loader 的边界。
2. **把 Context 语法接到同一个 Registry。** 服务属性、依赖声明、`provide` 与 `set` 的语义映射。
3. **Promise、生成器 disposer 与 Scope。** 从 `ctx.effect` 进入清理边界，处理初始化失败、异步清理和重复释放。
4. **跑通第一个未修改插件。** 从 storage/storage-json 开始，观察读写、更新和卸载后的行为。
5. **用真实事件验证兼容。** 以 repeat-tool-reminder 为例，区分直接触发 hook 的测试和完整 Agent turn。
6. **接入原版 Loader 和 boot。** 区分手动挂载、配置条目、YAML 读取和完整 profile 启动。
7. **HMR 的替换、失败与回滚。** 先建立可复跑的双宿主测试，再写实现文章。
8. **兼容边界如何记录。** 将已知差异、未覆盖能力和回归缺陷分开，而不是用“完全兼容”概括。

证据起点为 `packages/core/src/bridge`、`test/compat/dsh/smoke.ts`、`docs/DSH-BRIDGE-PLAN.md` 和 `docs/SEMANTIC-DIVERGENCES.md`。既有验证记录不视为本轮重新测试结果。

## 系列四：从 DSH 学习 Agent runtime

本系列先做上游阅读和最小实验，当前不宣称仓库已有原生 Agent runtime。

1. **Agent 接口与 AgentLoop 驱动。** 哪些操作属于公开句柄，哪些属于执行器；用确定性的假模型做第一轮调用。
2. **Session、Turn、Step 和 Attempt。** 明确一次交互、一次模型/工具步骤、一次请求尝试的边界。
3. **Session 日志与消息投影。** 研究追加事实如何生成模型历史，区分日志重放和重新执行外部工具。
4. **LLM 适配与流式输出。** 从分块输入到完整消息，处理取消、错误和未完成尝试。
5. **工具注册与执行管线。** 接上 schema、策略、执行、结果和后处理；讨论并行执行与结果顺序。
6. **Inbox、steering 与取消。** 新输入什么时候进入下一步，中断如何传到实际请求或工具。
7. **上下文组装、重试与压缩。** 哪些输入按步骤冻结，哪些事实需要入日志；先阅读上游再确定本地设计。
8. **Resume、fork 与子 Agent。** 区分持久状态恢复、运行对象重建和子任务所有权。

第一阶段实验只需假模型、一种本地工具、内存日志和取消测试，不依赖 API 密钥。持久化、压缩、子 Agent 和协议入口逐项增加。每篇注明“上游机制阅读”“本地实验”或“已实现”，避免混写。

## 系列五：混合运行时与组合宿主

1. **两种插件，共享同一 Registry。** 从现有 mixed-plugin-demo 解释 Cordis 提供者与原生消费者互通。
2. **Effect 与 Promise 的执行边界。** 分析取消、错误和资源所有权是否真正跨过边界；包装成 Promise 不代表取消自动贯通。
3. **Profile、bundle 和 patch。** 分清发行组合、静态装配与运行中重协调，说明 `@etsc/host` 的实际子集。
4. **同一 Agent 更换能力提供者。** 研究服务定义、提供者和消费者的分工；以工具或存储的局部替换做实验。
5. **运行中替换如何影响当前步骤。** 明确旧请求、工具执行、绑定快照和新实例之间的责任。
6. **三个容易混淆的 scope。** Effect Scope 是资源边界；Cordis 上下文/realm 控制服务解析；DSH Agent scope 管理局部注册的可见性。先验证每种关系，再讨论是否共享底层机制。

“混合”在这里优先指同一进程中两种插件风格共存。跨进程、远程宿主和多 Provider 编排属于后续专题，不能由共享 Registry 推导出已经支持。

## 当前内容如何迁移

保留现有 `/docs/*` 地址，先分类和交叉链接，真正移动时加重定向。

| 当前页面               | 推荐位置             | 需要处理                                    |
| ---------------------- | -------------------- | ------------------------------------------- |
| index、quickstart      | 使用文档             | 首页改为学习项目定位；快速开始保持可运行    |
| why                    | 博客系列二的导读     | 保留 Scope 的正确分工；论文解读需另核对原文 |
| registry               | API/实现索引与系列二 | 把契约查询和实现推导拆开，互相链接          |
| lifecycle              | 使用文档与系列二     | 使用页讲状态与排错，博客讲状态机如何得出    |
| services-events-config | 使用文档             | 拆成服务隔离、配置、事件三篇任务指南        |
| cordis-bridge          | 使用文档             | 增加实际验证范围，链接桥接系列              |
| profile                | 使用文档             | 明示私有 host 包、补丁范围与 DSH 差异       |
| architecture           | 使用文档的架构概览   | 只概括当前实现，历史推导链接博客/ADR        |

API 列表应从公开导出维护索引，再人工补充语义、失败和生命周期契约。不要从 internal 文件自动生成一个看似稳定的公共 API 集合。

## 每篇实现教学的写法

以一个具体失败或需求开篇，随后给出最小模型、实现、运行结果和取舍。读者必须能够运行命令并检查同一个结果。

- 标明仓库提交、上游版本、Effect 版本和文章状态。
- 给出前置文章和一个明确学习目标。
- 代码链接到实际文件；可复制代码需要编译或运行验证。
- 至少包含一个正常路径和一个与主题相关的失败/卸载路径。
- 区分上游事实、本地实现与作者的设计选择。
- 需要解释时序时画时序图；需要解释状态时画状态图，避免装饰图片。
- 结尾链接对应使用指南、API 页、测试和下一篇，不重复总结营销卖点。

文章目录只列已有文章；未完成选题保留在规划页。博客元数据可用 `series`、`order`、`prerequisites`、`status`、`implementationCommit` 和 `upstreamRef`，字段应在接入站点时通过 schema 校验。

## 首批实施顺序

1. 调整项目首页定位，建立三个入口与各自索引，保持现有地址。
2. 完成 Scope 文章与资源清理实验，再完成 Context/Layer 与动态依赖的边界文章。
3. 建立 Plugin、Registry、Instance 的 API 页，同时写绑定身份和消费者先卸载两篇实现教学。
4. 把现有 mixed-plugin-demo 和 DSH storage 对照整理成两篇不同层次的教程。
5. 整理 Profile host 文档，明确它与原版 Loader/HMR 的边界。
6. 以 DSH 官方 Agent/Session/Tools 分层设计最小 Agent 实验，再开始 Agent runtime 系列。

完成标准是每一步都有对应源码、运行命令和可观察结果。计划不预设每周篇数，也不将未运行的测试计为通过。

## 来源与核实边界

已读取以下 DSH 官方仓库文档。链接使用 `master`，会随上游变化；写正式实现文章前需要固定可访问的提交。

- [Architecture][architecture]：插件架构、profile/bundle、三类事件、turn flow、日志与能力分工。
- [Cordis primer][primer]：依赖、作用登记、分发模式与 Loader 配置。
- [Cordis tutorial][tutorial]：先实践核心机制，再进入 Harness 的教学顺序。
- [Core][core]：Agent 接口、AgentLoop 驱动及服务/事件归属。
- [Agent lifecycle][agent-lifecycle]：turn/step 时序和持久事实与实时通知的区别。
- [Tool execution pipeline][tool-pipeline]：工具执行阶段与调度顺序。
- [Capability seams][capabilities]：服务定义、提供者与消费者的归属索引。

本轮访问旧基线 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` 的 architecture 原文未成功；GitHub API 返回的当前分支 SHA 为 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`，但对应固定 SHA 的追加文档请求也未成功。因此这份规划不声称固定提交文档已验证。单独的 Cordis API context 和 Session 子系统页面未成功获取；API 细节文章需要补查，不以猜测补全。

本轮没有重新核对 Cordis 论文全文、Effect 内部实现或完整生产 DSH profile。正式文章中的这些部分分别需要原文、当前 Effect v4 源码和实际对照测试作为依据。

[architecture]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md
[primer]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-primer.md
[tutorial]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cordis-tutorial/index.md
[core]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/core.md
[agent-lifecycle]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/agent-lifecycle.md
[tool-pipeline]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/tool-execution-pipeline.md
[capabilities]: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/capability-seams.md
