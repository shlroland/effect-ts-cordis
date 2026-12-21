# 原生 Agent 特性清单

2026-12-20 更新 · [当前实现计划](#当前实现计划) · [沙箱选型与实测](SANDBOX-REUSE-RESEARCH.md)

最初记录于 2026-12-11，来源为会话 `01a263aa-c247-7700-9360-e1cea8d38316`。

## 目标与范围

- 继续完善原生插件，把项目作为实验各种 agent 模式的通用底座。
- 以 Pi 为主要参照，同时比较 OpenCode、Codex 和 DSH 的优秀特性。
- 复用现有 Loop、Session、工具注册与上下文压缩机制。
- TUI、GUI 暂缓；不以完整重写 dsh-base 为交付目标。
- 历史讨论固定参考：Pi `1.9.1 / 7cf495dd7a`，DSH `da0d9842`；这些是讨论基准，不代表当前最新版。

## 功能路线

### 已交付基线

按 `main@52d1c4c` 核对。设计稿与独立实验不计入已交付能力。

| 领域                                     | 已有能力                                                                                                                                      | 剩余边界                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 原生运行时与工具                         | AgentLoop、Session、工具调度、[工作区工具](../packages/workspace-tools/README.md)、项目指令、Skills、审批、[Headless H1–H5](HEADLESS-PLAN.md) | 工具审批和进程内连接不能提供系统隔离        |
| 模型与上下文                             | [模型 M1–M3](MODEL-PROVIDER-PLAN.md)、[上下文 C1–C7 与动态预算 B1–B4](CONTEXT-MANAGEMENT-SUMMARY.md)                                          | 已有长任务样例和回放，Goal 自动续跑仍待实现 |
| 外部工具                                 | [MCP](MCP-TOOLS-PLAN.md) 与[网页工具](WEB-TOOLS-PLAN.md) 已接入                                                                               | 可选启用，后续增强另计                      |
| [Environment E0–E5](ENVIRONMENT-PLAN.md) | 文件、命令、项目指令与 Skill 共用执行环境，已验证绑定释放                                                                                     | Local 沿用宿主权限，E5 只验证后端可替换性   |

### 当前实现计划

下表按技术依赖分组，供排期参考。**沙箱建议先对照两种原生接入方式，Memory 可独立调研。** 同一批内的工作可以独立推进。基础 Goal、PTC 和只读委派都可用现有离线样例验证。

| 批次       | 工作项                                                                           | 当前状态                            | 首个验收目标或依赖                                                                                                      |
| ---------- | -------------------------------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1          | [原生沙箱 S1–S3](SANDBOX-REUSE-RESEARCH.md#建议实施与验收)                       | S0 已完成 macOS 独立初测            | 比较 Anthropic 独立管理进程与 Carderne 同进程多实例，选定首个适配器。验证工作区与子进程受同一策略限制，失败不回退 Local |
| 1          | [Goal G1–G3](AGENT-GOAL-PLAN.md#分阶段验收)                                      | 已有设计                            | 单 Session 内创建、暂停、继续与验收。用户输入优先，预算耗尽或无进展可停止                                               |
| 1          | [PTC 阶段 1–2](PTC-RUNTIME-PLAN.md#分阶段验收)                                   | 已有设计和双后端实测                | Psychoscript 与 QuickJS-WASI 共用契约，子调用逐项审批和计量，验证聚合、取消和超限                                       |
| 1          | [多 Agent M1–M2](MULTI-AGENT-PLAN.md#分阶段验收)                                 | 已有设计与隔离探针                  | 先用只读材料。三项任务、两个并发位，按序汇合，取消后无残留执行或授权                                                    |
| 2          | 持久化任务、Goal G4–G5、PTC 阶段 3–4                                             | 恢复机制已有离线实验，Durable 暂缓  | 出现跨进程恢复需求时，评估可选 Effect Workflow 与 Session 日志的分工。重启后不重复写入，等待可重连，旧授权失效          |
| 2          | [Plan → Execute、Reviewer](AGENT-MODES-RESEARCH.md#实施顺序与验收) 与多 Agent M3 | 已有初步方案                        | 明确计划修订和交接规则。无效计划零写入，审查只针对冻结的产物版本                                                        |
| 2          | [Docker S4](SANDBOX-REUSE-RESEARCH.md#建议实施与验收) 与并行写保护               | Docker 有实施计划，写保护待验证     | 在独立副本中验证变更导出、基线冲突和资源回收。真实并行写入前先验证工作区隔离                                            |
| 3          | [多 Agent M4–M9](MULTI-AGENT-PLAN.md#分阶段验收)                                 | 已有设计                            | 消息唤醒和工作项领取先行，隔离写入与集成验收通过后再验证 Swarm。团队恢复与 Goal、PTC 组合最后验收                       |
| 收尾       | [通用实验框架与回放](AGENT-MODES-RESEARCH.md)                                    | 已有离线探针，按讨论后置            | 各模式先保留用例、输入和证据。最后统一运行、评分、成本对照和只读回放                                                    |
| 客户端阶段 | 客户端独立宿主、双向 RPC、TUI / GUI                                              | 宿主与 RPC 已有调研，客户端集成暂缓 | 先沿用进程内 SDK 与 Headless。若任务需跨客户端存活，提前明确宿主生命周期                                                |

### 待调研与候选需求

- **Memory 优先调研**。对比 [EverOS](https://github.com/EverMind-AI/EverOS)、Mem0、Letta 与 Coding Agent 的记忆方案，检查用户偏好、项目知识、执行经验和 Skill 的写入、更新、删除与跨会话隔离。选型后再安排实现。
- **后续调研**。补齐 Checkpoint / Undo / Fork、Hooks、动态工具发现、多模型路由、代码智能与 Windows 原生隔离。先判断已有能力可复用的范围。
- **工作区工具候选**。原生目录查看、跨文件 `apply_patch`、图片和 PDF 读取暂未排期。

### 早期功能清单

下表保留最初划分的功能范围。实施状态与优先级以上方[当前实现计划](#当前实现计划)为准。

| 阶段 | 特性                            | 具体范围                                                                                                                                                                                                  |
| ---- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | 原生工作区工具                  | 独立 `@etsc/workspace-tools` 包；read、write、后续 edit / apply_patch、搜索和目录查看                                                                                                                     |
| 1    | Shell / 进程执行                | 输出限制、超时、取消、退出码、子进程清理，共用工作区配置                                                                                                                                                  |
| 1    | 工作区与项目指令                | 固定 cwd、工作区根目录、AGENTS.md 发现与加载规则                                                                                                                                                          |
| 1    | Skills                          | 发现与元数据目录、按需读取正文、显式调用、相对资源定位、重名诊断                                                                                                                                          |
| 1    | 权限策略                        | [@etsc/agent-permissions](../packages/agent-permissions/README.md) 提供 allow / deny / ask、审批等待与取消、非交互策略                                                                                    |
| 1    | 最小 Headless 接口              | [@etsc/agent-headless](../packages/agent-headless/README.md) 已完成[接入方案](HEADLESS-PLAN.md) H1–H5，覆盖实时事件、快照恢复、审批、回合控制、[宿主示例](../examples/agent-headless/README.md)和打包验收 |
| 1    | 上下文管理验证                  | 复用已有压缩，补工具输出预算，验证真实长任务。参考[请求用量与长回合压缩调研](CONTEXT-MANAGEMENT-RESEARCH.md)                                                                                              |
| 2    | 模型接入                        | 可复用 provider 配置、凭据入口、模型能力与用量记录                                                                                                                                                        |
| 后续 | 统一上下文预算与动态 Token 配额 | 根据模型窗口和输出预留统一分配输入预算，先接入 [Skill 目录](SKILL-LOADING-PLAN.md#动态-token-配额)，与[上下文压缩](CONTEXT-COMPACTION-PLAN.md#6-自动触发与预算)共用计量规则                               |
| 2    | Environment 执行环境            | [E0–E5 已实施](ENVIRONMENT-PLAN.md#e5-综合验收结果)，统一文件、进程、项目指令和 Skill 的访问，已验证插件图绑定与生命周期                                                                                  |
| 2    | 沙箱后端                        | 对照[原生运行时](SANDBOX-REUSE-RESEARCH.md)与 [Docker](DOCKER-ENVIRONMENT-PLAN.md)，验证工具与子进程的文件、进程和网络边界                                                                                |
| 2    | MCP 与网页工具                  | [MCP](MCP-TOOLS-PLAN.md) 和[网页工具](WEB-TOOLS-PLAN.md) 已独立接入，按需启用                                                                                                                             |
| 3    | 模式实验                        | ReAct、串行与有限并行、Plan → Execute、Reviewer、多 agent、PTC、长任务自主运行                                                                                                                            |
| 后置 | TUI / GUI                       | 会话浏览、交互审批、工具展示                                                                                                                                                                              |

Skills 只提供指令，不自动授予权限。cwd 和路径解析不等于沙箱。

## 近期优先级与 Durable 暂缓决定

2026-12-20 更新。近期优先完善 Agent Host 与双向 RPC、PTC 和 Goal，继续推进 Docker 沙箱、权限与写保护。通用 Workflow 插件可以独立评估，普通 Agent 和 Goal 不强制依赖 Workflow 或 Cluster。

**暂缓 Durable 开发，保留恢复所需的设计信息。** 等上述能力的运行流程稳定，或出现明确的跨进程恢复需求时，再按以下顺序评估。无需等所有 Agent 功能完成。

1. 宿主级恢复。先解决输入持久化与去重，再评估中断后如何核对状态、获得授权并启动新的 Turn。
2. 运行时级恢复。根据实际场景决定是否需要在原 Turn 内恢复审批、工具调用、模型请求和 PTC 程序。
3. 后续再推进 Plan → Execute、Reviewer、多 Agent 编排与通用模式实验。分布式部署按需考虑。

恢复设计要点、候选方案与崩溃实验见 [Durable Agent 调研](DURABLE-AGENT-RESEARCH.md#后续开发备忘)。

## 上下文管理验证

- C1.1 已接入 [TokenMeter](../packages/token-meter/README.md)。手动和自动压缩共用同一套请求与文本估算规则。装配方式和兼容性见 [ADR 0008](adr/0008-token-meter.md)。
- [C1.2](PROVIDER-USAGE-PLAN.md) 已接入模型报告的用量和请求前缀校验。自动压缩只对匹配前缀后的新增内容做估算。
- [C1.3](CONTEXT-USAGE-PLAN.md) 已支持按来源分析上下文用量。[宿主示例](../examples/context-usage/Run.ts) 展示每步预算和最大工具结果。
- [C2](TOOL-RESULT-PRUNING-PLAN.md) 已验证可选的旧工具结果裁剪。最新工具组或固定输入本身过大时仍可能超限。
- [C3](INTRA-TURN-COMPACTION-PLAN.md) 已支持可选的回合内压缩。模拟任务在一个 Turn 内完成 24 次工具调用和最终回复。
- [C4](LONG-TASK-VALIDATION-PLAN.md) 已通过离线证据保留与中断恢复测试。首组 DeepSeek 实测完成编辑和配置检查，摘要未提交，后续日志读取超限。
- [C4.4](LONG-TASK-VALIDATION-PLAN.md#c44-摘要预算与复验) 已统一摘要计量单位并补充工具调用统计。DeepSeek 复验完成 17 份日志检查、2 次摘要提交和 1 次配置修改。
- [C5](TOKEN-ESTIMATION-BIAS.md#c5-复验) 已按可见内容的 UTF-8 字节数除以 4 估算，保护未完成的工具证据，并在选取摘要切点时考虑已观测到的低估。DeepSeek 复验通过，20 次主模型请求、2 次摘要。
- [C6](CONTEXT-CAPACITY.md) 已用 12 次 DeepSeek 请求核对全量估算。按 4,096 的实验窗口，首次请求漏判 3 次，摘要请求漏判 4 次。离线回放显示，统一放大估算会误拦可用请求。
- [C7](INPUT-RESERVE.md) 已回放 50 条请求和 32 种窗口，并完成 18 组离线长任务。修复单独成块的短摘要被重复压缩的问题。额外输入预留会增加误拦与摘要调用，暂不开放倍率配置。

## 模型接入进展

- [M1](MODEL-PROVIDER-PLAN.md) 已完成。根据[调研](MODEL-PROVIDER-RESEARCH.md)和 [Effect AI 扩展实验](EFFECT-AI-EXTENSIONS.md)复用现有 Responses 适配器。宿主与插件可以注册自定义 Provider，对话和摘要各自使用[模型引用](adr/0009-model-reference.md)。已验证请求选择、用量指纹、路由生命周期、取消和旧会话恢复。M1 前后 18 组 C7 离线任务结果和调用次数逐组一致。独立发包待定。
- [M2.1 调研](MODEL-CAPABILITIES-RESEARCH.md)已对照 Pi、OpenCode、DSH 和 Codex，验证宿主目录与按 ID 请求可以分开，输出预留也不会自动限制 HTTP 请求。
- [M2.2](MODEL-PROVIDER-PLAN.md#m222-目录注册与查询) 已完成静态模型目录的校验、注册和查询。允许直接调用目录外模型。
- [M2.3](MODEL-PROVIDER-PLAN.md#m233-单次请求输出上限) 已将目录中的窗口和输入上限接入对话与摘要。运行时检查重绑，Responses 支持显式单次输出上限。
- [M3](MODEL-PROVIDER-PLAN.md#m33-协议验收回归) 已完成 Responses 协议验收，覆盖出站参数、流式工具调用、非流式摘要、用量恢复、错误重试和取消。C7 的 18 组回放与 M1 基线逐组一致。

## 统一上下文预算

- [B1 调研](CONTEXT-BUDGET-RESEARCH.md) 已比较 Pi、OpenCode、DSH、Codex 的容量和目录配额，验证当前 Skill 目录大小及变更对前缀和历史累计开销的影响。
- [B2.1](CONTEXT-BUDGET-RESEARCH.md#b21-值类型与计算) 已提供 Runtime 共用的 RequestBudget、Unit、InputCapacity 和 resolve。压缩配置与 TokenMeter 已引用共享类型。
- [B2.2](CONTEXT-BUDGET-RESEARCH.md#b22-迁移已有消费者) 已将对话和摘要容量解析及输出预留校验迁移至 ContextBudget，保留 inputLimits 的公开接口和压缩策略。
- [B2.3](CONTEXT-BUDGET-RESEARCH.md#b23-验收) 已完成统一容量模块验收。1,378 组容量计算（含错误结果）和 18 组 C7 离线任务均与 M3.3 基线一致。
- [B3 设计](CONTEXT-BUDGET-RESEARCH.md#b3-skill-目录使用请求级预算) 已细化为请求预算快照、目录渲染及可见历史增量三个实施阶段。B4 负责增量、模型切换、压缩恢复和长任务的综合验收。
- [B3.1](CONTEXT-BUDGET-RESEARCH.md#b31-在组装请求前解析容量) 已接入请求级容量快照，自动压缩和 ContextMessages 使用同一步解析结果。
- [B3.2](CONTEXT-BUDGET-RESEARCH.md#b32-目录配额和渲染) 已实现 Skill 目录配额、名称优先降级和实际正文计量。
- [B3.3](CONTEXT-BUDGET-RESEARCH.md#b33-可见历史增量和压缩刷新) 已实现可见历史余额、增量规划、压缩后完整请求试算，并开放 `dynamicCatalogBudget`。下一步进行 B4 综合离线验收。
- [B4.1](CONTEXT-BUDGET-RESEARCH.md#b41-容量模型切换及隔离) 已完成共享容量、模型切换、Session 隔离、字节计量和 Provider 重绑集成验收。
- [B4.2](CONTEXT-BUDGET-RESEARCH.md#b42-大目录变更及压缩) 已完成 240 个 Skill 的目录变更、权限、JSONL 恢复、主动压缩和溢出刷新集成验收。
- [B4.3](CONTEXT-BUDGET-RESEARCH.md#b43-长任务对照与回归) 已完成 6 组目录预算长任务对照和 C7 全部 18 组回归。动态目录在三个实验窗口均完成任务。上下文管理阶段完成，见[阶段总结](CONTEXT-MANAGEMENT-SUMMARY.md)。

## read 的原始验收范围

文本读取已在[工作区工具](../packages/workspace-tools/README.md)中实现。以下保留原始需求，目录与多模态读取另行排期。

- 接口：`read({ path, offset?, limit? })`。offset 从 1 开始，limit 为正整数。
- cwd 在插件挂载时固定；相对路径基于 cwd，支持绝对路径；首版不展开 `~` 和环境变量。
- 首版支持 UTF-8 文本；图片、PDF、目录展示后置。
- 流式读取，限制内存；初始建议上限为 2,000 行 / 50 KiB UTF-8 正文，配置可调。
- 保留正文与换行；结构化结果包含路径、实际行范围和继续读取位置，展示层可加行号。
- 不为精确总行数扫描整个文件；不静默截断超长行，明确报错并提供读取建议。
- 空文件成功；非空文件 offset 越界、目录、二进制、无效 UTF-8 均提供清晰诊断。
- 允许并行读取；取消后关闭句柄；复用 Effect FileSystem、Path 和现有工具审批边界。
- 验收覆盖分页、中文跨块、CRLF、空文件、超长行、大文件、取消、插件卸载及通过公开 Tools.execute 读取真实文件。

## write 与写保护：讨论形成的设计方向

write 与 edit 已接入。以下保留早期设计与候选验收条件，跨 Agent 读取版本保护和跨文件补丁仍需单独验证。

- 接口：`write({ path, content })`，UTF-8 原样写入，自动创建父目录，支持空字符串；返回路径与实际字节数。
- 采用原子发布目标行为；明确符号链接、硬链接与权限语义，不能直接假设 rename 满足所有要求。
- 同一宿主共享文件修改协调，write、edit、apply_patch 共用；单 Agent 批次独占不足以保证跨 Agent 互斥。
- 可选读取版本保护：每个 Agent / Session 独立记录读取版本，防止一个 Agent 的读取为另一个提供覆盖依据。
- 内部写入意图区分 create-if-absent、replace-if-version、overwrite；不要求模型传版本 hash。
- 宿主共享 Semaphore 协调发布；Agent 独立 Ref 保存观测版本；Layer 负责服务构建、依赖与共享范围，不能替代互斥。
- Scope / acquireRelease 清理临时文件；读取、准备和等待锁可取消；仅发布与状态更新使用小范围不可中断区。
- 审批在锁外；最终版本检查在审批后、发布前，且与修改处于同一协调区。
- 创建操作必须具备不覆盖已有文件的发布语义，不能使用 exists 后普通 rename 冒充条件创建。
- 内部锁不能阻止编辑器或外部进程；原子替换、版本保护和互斥的保证范围分别说明。
- 验收：两个 Agent 读同一版本，A 修改后 B 报 StaleFile；发布前失败或取消保留旧文件并清理临时文件；发布后取消保留已提交结果与状态；审批拒绝不修改文件。

## 模式实验的后续需求

[P1 模式实验调研](AGENT-MODES-RESEARCH.md) 已完成离线探针，记录了调度对照、阶段交接和只读多 Agent 的实施建议与验收条件。运行器和角色编排待实现。

- 同一任务切换模型、提示词、工具集、调度策略与预算；保存实验配置、Session 日志与结果，支持重复运行与回放。
- Plan → Execute / Reviewer：结构化产物、阶段交接、独立上下文，复用同一 Driver。
- [多 Agent 系统设计草案](MULTI-AGENT-PLAN.md)从只读并行委派开始，逐步验证角色隔离、工作项领取、共享消息板和 Swarm 集成验收。尚未实现。
- [PTC 双后端设计草案](PTC-RUNTIME-PLAN.md)以 Psychoscript 的执行语义为参考，统一脚本接口，比较 Psychoscript 与 QuickJS-WASI。内部工具调用沿用现有权限与调度。尚未接入。
- [Goal 自主长任务设计草案](AGENT-GOAL-PLAN.md)先覆盖单 Agent 在同一 Session 内的自动续跑、验收、预算与中断恢复。可独立于 PTC 使用，尚未实现。
- 验证完整真实任务：加载项目指令与 skill，搜索并修改文件，执行检查，重启后继续会话。

## 相关现有计划

- [Effect 4.2 应用评估](EFFECT-4.2-PLAN.md)涵盖运行时诊断、宿主 RPC、工具结果、进程退出状态和 Effect UI，均待逐项讨论。
- [架构](ARCHITECTURE.md)
- [原生插件计划](S7-NATIVE-PLUGIN-PLAN.md)
- [DSH 兼容计划](DSH-BRIDGE-PLAN.md)
- [上下文压缩计划](CONTEXT-COMPACTION-PLAN.md)
