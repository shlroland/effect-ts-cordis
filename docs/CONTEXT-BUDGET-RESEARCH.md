# B1 统一上下文预算与动态 Skill 目录配额

调研日期 2026-12-18。本仓库基线 `3d9bace`。沿用 M2.1 的四个固定上游提交，核对源码路径和相关测试，便于与上一阶段比较。上游行为来自源码阅读，本仓库数据来自本地离线实验。[M2.1 调研](MODEL-CAPABILITIES-RESEARCH.md)

## 建议

先把请求容量计算从压缩策略中抽出，复用现有模型目录、TokenMeter 和注册快照。Skill 目录作为第一个可选配额消费者，试验使用有效输入预算的 2%，保留显式字节上限。目录配额随模型和宿主配置变更，同一配置下保持稳定。

继承现有 ContextMessages 的目录增量和历史恢复语义。普通新增和替换也要考虑当前可见历史中已经发送的目录内容，避免每个 Step 都消费一份全额配额。压缩仍负责缩减历史并检查完整请求是否容纳得下。

## 四个 Harness 的比较

| 维度       | Pi                                         | OpenCode                                           | DSH                                                 | Codex                                                                                    |
| ---------- | ------------------------------------------ | -------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 输入容量   | 窗口减压缩预留，发送前另计算输出空间       | 根据总窗口与独立输入上限计算压缩容量，输出限制另算 | 针对有效路由解析输出预留和压缩余量                  | 分别解析模型窗口、有效输入余量和压缩阈值                                                 |
| Skill 配额 | 所查 XML 渲染路径列出全部可见条目          | 所查 guidance 渲染路径列出全部可见条目             | 单条描述长度默认 500 字符                           | 根据解析后的窗口取 2%，支持显式 Token 覆盖和字符回退                                     |
| 目录变动   | 对 SystemMessage 的结构化 section 生成差量 | 固定 epoch 初始指令，后续更新写入持久事件          | 每步比较可见历史中的目录 digest，变化时追加替换目录 | 按步准备目录并渲染 world state；多种目录布局支持增量                                     |
| 配额不足   | 所查目录渲染层未见整体降级                 | 所查目录渲染层未见整体降级                         | 规范化并截断每条描述                                | 优先名称及定位信息，分配描述空间，必要时省略；grouped 路径还核算可见历史中的累计目录用量 |

### Pi · `8a6ac30d`

- `formatSkillsForPrompt` 只接收技能列表与读取工具形态。过滤禁止模型调用的条目，输出名称、描述和文件路径。SystemPrompt 根据工具可用性决定是否加入 Skills section。[目录渲染](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/skills.ts#L353-L394)、[提示词组装](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/system-prompt.ts#L190-L202)
- `AgentSession._preparePromptAndToolLoadout` 使用当前模型和工具声明生成结构化 section，与消息中现有 section 计算差量，仅发生变化时返回系统消息。[section 更新](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/agent-session.ts#L1870-L1894)
- `shouldCompact` 以窗口减预留量判断，`clampMaxTokensToContext` 根据预计输入和安全余量收紧单次输出。两条路径分别管理历史压缩和单次输出。[压缩阈值](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/compaction/compaction.ts#L264-L270)、[输出限制](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/api/simple-options.ts#L25-L59)

### OpenCode · `216c0dd3`

- `SkillInstructions.load` 读取有效权限过滤后的目录，排除无描述或关闭自动调用的条目，按 ID 排序。该接口只接收权限策略，渲染全量可见列表。[目录实现](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/skill/instructions.ts#L16-L84)
- `SessionRunner.prepareContext` 在每个 Step 或 Retry 读取当前选择和指令。InstructionState 保存内容差量及冻结后的文本，epoch 初始投影从初始值重建。技能列表分别处理新增、变更和移除。[准备阶段](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/runner/llm.ts#L274-L281)、[指令提交](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/instruction-state.ts#L38-L87)、[初始投影](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/instruction-state.ts#L211-L221)、[列表差异](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/instructions/index.ts#L244-L268)
- `inputWindow` 与 `calculateCeiling` 处理独立输入上限和压缩 buffer，`outputLimit` 使用已测量前缀及带余量的估算输入计算输出请求量。保留初始指令与追加更新的方式与本项目现有 ContextMessages 接近。[压缩容量](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/compaction.ts#L1229-L1252)、[输出限制](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/model-request.ts#L104-L113)

### DSH · `5cbf6b8d`

- tool-skill 配置默认每条描述最多 500 字符。`catalogDescription` 先规范化空白、再截断。所查配置允许控制单条描述和排除项。[配置](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/skill/tool-skill/src/index.ts#L32-L79)、[描述截断](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/skill/tool-skill/src/index.ts#L440-L443)
- agent/pre-step 读取快照、过滤调用资格和排除项，将条目和发现完整性共同计算 digest。`catalogHistory` 从 Session 可见历史寻找已发布目录，一致时跳过，目录变化时追加替换消息。压缩移除旧目录后可以重新发布。[准备阶段](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/skill/tool-skill/src/index.ts#L245-L284)、[可见目录](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/skill/tool-skill/src/index.ts#L410-L427)
- `resolveCompactSpec` 针对实际目标计算窗口减有效输出预留后的 message budget，再扣 headroom 得出 pressure budget。阈值取比例阈值和 pressure budget 的较小值，保留量另行计算。它返回独立配置快照。本项目可共享容量计算，压缩插件继续持有自身阈值策略。[预算解析](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/config.ts#L145-L209)

### Codex · `c618b100`

- `skill_metadata_budget` 使用解析后窗口的 2% 向下取整且至少为 1 Token，缺少窗口时回退 8000 字符。显式 `max_context_tokens` 覆盖默认比例，显式值最多 10000 Token。自动分支继续取 2%。Token 模式按 UTF-8 字节数除以 4 近似，字符模式按 Unicode 字符数。[预算公式](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/render.rs#L188-L214)、[计量](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/render.rs#L216-L254)
- ModelInfo 区分解析窗口、按百分比保留余量的可用窗口和自动压缩限制。grouped 入口在 Step 准备目录后用本次 `model_info.resolved_context_window()` 计算配额。[模型容量](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/protocol/src/openai_models.rs#L606-L629)、[grouped 入口](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/extension.rs#L270-L315)
- 传统分配函数先尝试完整目录，再为全体最短条目留空间，剩余空间按轮询给各条描述。最短条目仍超限时才省略。较新的 grouped renderer 先容纳名称及定位信息、头尾说明，再二分公共条目上限。[分配函数](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/render.rs#L435-L475)、[描述分配](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/render.rs#L523-L562)、[grouped renderer](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/prompt_catalog/budget.rs#L46-L172)
- grouped 更新先从配额扣除此前已发送的目录内容，再决定普通新增和变更可使用的余额。撤回与恢复通知即使配额耗尽也要送达，其用量计入未来更新。相关测试覆盖截断范围外的编辑不会产生新消息，以及初始目录加更新正好放入预算的边界。多来源布局还在预算和 cloud 目录指纹都相同时复用前次分配，变化时重新协调。[grouped 更新](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/prompt_catalog/world_state.rs#L228-L242)、[测试](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/prompt_catalog/catalog_tests.rs#L295-L341)、[多来源配额](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/world_state_catalogs.rs#L205-L269)

## 本仓库现状和实验

- ContextCompaction 的 `inputLimits` 已计算窗口、输出预留、余量与输入上限交集。现有 `PrepareContext` 只提供 Session ID、历史和新输入。AgentLoop 在组装 ContextMessages 之后才执行 `PreStep` 并让压缩插件绑定目录快照，因此 Skill 目录需要更早的预算入口。[容量计算](../packages/context-compaction/src/ContextCompaction.ts)、[请求组装](../packages/agent-runtime/src/AgentLoop.ts)
- `Skills.current` 先过滤当前可见条目，然后依据可见技能对象缓存渲染结果。`skillInstructions` 对排序后的完整 JSON 描述按字节选择可容纳的条目，默认 `Infinity`，超限时跳过整条。旧计划中的 32 KiB 默认值和逐级截断属于待办方案，当前 README 将 `maxCatalogBytes` 描述为显式配置。[缓存](../packages/workspace-tools/src/skills/Skills.ts)、[渲染](../packages/workspace-tools/src/skills/SkillInstructions.ts)、[旧计划](SKILL-LOADING-PLAN.md#动态-token-配额)、[README](../packages/workspace-tools/README.md#skills)

### 目录大小对比

生成 200 个自动调用可见的 Skill，名称为 `skill-000` 至 `skill-199`，描述使用相同的中英文短句（`Review source files and verify the result. 保留工单编号与检查记录。`），每次含一个末尾空格并重复 5 次。调用现有 `skillInstructions`，把条目用两个换行拼接，再用默认 TokenMeter 估算其文本。全量展示测得 91,198 字节和 22,800 Token。显式 32 KiB 上限展示 71 条，32,374 字节和 8,094 Token。

以下用宿主窗口的八分之一作为输出预留，默认安全余量 5%，以 `floor(available * 0.02)` 作为试验配额。先将配额乘 4 当作现有字节渲染器的输入，另把描述临时设为空以测量名称优先渲染的下界。

| 宿主窗口 | 可用输入 | 试验配额 | 当前渲染条数 | 空描述渲染条数 |
| -------: | -------: | -------: | -----------: | -------------: |
|     4096 |     3379 |       67 |            0 |              4 |
|    16384 |    13516 |      270 |            2 |             19 |
|    32768 |    27033 |      540 |            4 |             38 |
|   128000 |   105600 |     2112 |           18 |            150 |

空描述列只用于估计名称容量，尚未计入真实消息外层标签、撤回提示和目录省略说明。实际 B3 要用计量器验证最终渲染文本和完整 Prompt。结果说明只给现有按完整条目跳过的渲染器动态上限，小窗口可能一个名称也看不到。

### 目录收缩与 Prompt Cache

用真实 ContextMessages 注册同一份合成目录，并准备首轮消息。初始 32 KiB 目录为 32,374 字节。目录和配额相同时第二次 prepare 返回 0 条更新。把字节上限降到 500 时，新有效目录只含 1 条，prepare 生成 70 个移除变更，更新文本仍有 4,968 字节。用实际 `toPrompt` 和 `requestPrefix` 检查，旧请求的前缀指纹一致，旧目录正文依然处于历史中。

所以目录配额应描述模型当前获知的目录，并为任一 Step 的普通变更加上可见历史累计用量约束。完整请求的计量仍须包括旧消息。缩小配额本身无法回收已发送的输入空间，应由压缩或合法历史投影完成。

## B2–B4 实施建议

### B2 共用容量值与预算解析

容量是模型与宿主策略的交集，采用 M2.3.1 已验收的计算。建议在 `packages/agent-runtime/src/ContextBudget.ts` 定义纯计算模块，从 Runtime 根入口按命名空间导出。ContextCompaction、TokenMeter 和后续的 Skills 都可以读取基础容量类型。TokenMeter 负责估算实际输入，ContextCompaction 根据可用容量决定何时裁剪和压缩。

#### B2.1 值类型与计算

将已有 RequestBudget Schema 移到 ContextBudget。保留三个配置字段和缺省余量规则，具体数值校验继续在容量解析阶段执行。定义共享单位类型 `Unit`，TokenMeter 保留公开的 `EstimateUnit` 类型名，并引用该基础类型。

```ts
export const RequestBudget = Schema.Struct({
  contextWindow: Schema.Number,
  outputReserve: Schema.Number,
  safetyMargin: Schema.optionalKey(Schema.Number)
})
export type RequestBudget = typeof RequestBudget.Type

export type Unit = "tokens" | "bytes"

export interface InputCapacity {
  readonly unit: Unit
  readonly contextWindow: number
  readonly outputReserve: number
  readonly safetyMargin: number
  readonly available: number
}
```

调用方传入已选模型的元数据及计量单位，`resolve` 通过 Effect 返回 `InputCapacity` 或类型化的 `ContextBudgetError`。省略 options 时默认按 Token 解析。输入值可以单独测试，解析过程无需注册服务或打开资源。

```ts
const capacity = yield * ContextBudget.resolve(budget, {
  unit: meter.unit,
  model: info
})
```

Token 模式按以下顺序计算。

1. 取宿主与已声明模型窗口的较小值，作为有效 `contextWindow`。
2. 采用显式 safetyMargin，省略时取有效窗口的 5% 并向上取整。
3. `remaining = contextWindow - outputReserve - safetyMargin`。
4. `available = min(remaining, maxInputTokens)`，缺少输入上限时采用 remaining。

宿主窗口、预留和余量必须为非负安全整数，剩余输入必须大于零。无效模型声明沿用 Model.Info Schema 校验。未声明模型时使用宿主限制，字节单位使用宿主字节窗口。零余量和零输出预留在已有合法请求中继续有效。摘要配置自身的正整数校验由压缩保留。

例如宿主窗口 16384，模型窗口 8192，独立输入上限 5000，宿主输出预留 512。有效窗口为 8192，默认余量为 410，剩余 7270，最终可用输入为 5000。ContextCompaction 会据此得到 4500 的触发阈值和 3750 的压缩目标。后续 Skills 可以使用 100 Token 作为该请求的试验目录配额。

B2.1 已从 Runtime 根入口导出 [`ContextBudget`](../packages/agent-runtime/src/ContextBudget.ts)。使用 `Model.Info` 和 `Schema.Natural` 校验模型元数据及数值，ContextCompaction 的配置引用共享 Schema，TokenMeter 的 `EstimateUnit` 引用共享单位类型。新增的 [9 项测试](../test/agent/context-budget.test.ts)覆盖完整容量值、独立输入上限、字节模式、非法预算及耗尽窗口，其中 18 组有效配置与原有 `inputLimits` 的 available 和 margin 一致。B2.2 将迁移调用方并统一输出预留约束。

#### B2.2 迁移已有消费者

- ContextCompaction 继续公开 `RequestBudget` 和 `inputLimits(budget, options?)`。实现调用 `ContextBudget.resolve`，将失败转换为原有 SessionError，再根据 available 计算 90% 触发阈值、向下取整的 75% 压缩目标。旧返回结构仍为 `{ available, margin, threshold, target }`。
- 将 M2.3.3 的预留约束作为容量模块的 `checkOutputReserve(capacity, maxOutputTokens)`。Token 模式下显式输出上限超过 outputReserve 时返回类型化失败，字节模式沿用字节预留。压缩入口补充模型/路由信息并转换为 SessionError。Llm 继续检查显式上限的数值、模型最大输出和 Provider 支持能力。
- 对话、摘要、手动和自动压缩都经过同一容量计算。沿用现有的 `step.pinCatalog`、摘要目录查询、注册身份检查及请求分派，后续 B3 再把预算准备提前到 ContextMessages 组装前。
- TokenMeter 的请求和文本计量、Usage 前缀与历史写入接口继续按原有语义工作。宿主 TOML 和公开导入路径继续使用现有形式。

B2.2 已完成上述迁移。`inputLimits` 调用共享的 `ContextBudget.resolve` 后按原公式计算压缩阈值和目标。实际请求的 `limitsFor` 使用同一容量值调用 `ContextBudget.checkOutputReserve`，并将输出预留冲突转换为携带 Provider 和 Model ID 的 SessionError。Token 模式允许显式上限恰好等于预留，零预留允许省略上限；字节模式的预留和 Provider Token 上限分开处理。原有 Llm 的输出能力校验仍适用于两种计量单位。

新增 4 项测试，覆盖显式上限的精确边界、零预留、字节预算、手动压缩拒绝超额上限及保护原始历史、摘要配置启动时的校验。容量兼容用例同时验证公开的四个返回字段。容量、压缩、Llm、本地 Responses 和依赖边界的 125 项测试均通过。全仓检查通过，847 pass、14 skip、0 fail。B2.3 将逐组核对 C7 的请求和提交次数。

#### B2.3 验收

先用原有 capacity 用例验证迁移前后全量数值一致，并覆盖共用 API 返回的单位、有效窗口、预留和余量。重点验证无元数据、独立输入上限、明确零余量、非法预算和字节计量。随后复跑压缩及本地 Responses 用例，核对构造请求前的错误结果、模型重绑、摘要分块和溢出重试。最后逐组回放 C7，要求模型调用、工具执行和摘要提交次数与 M3.3 基线一致。

验收使用 M3.3 的 `3d9bace` 与 B2.2 的 `03d197a`，Bun 1.4.4。将基线源码导出到临时目录，保留指向各自源码的 workspace 包链接，共用未变更的第三方依赖。核对 Runtime、ContextCompaction、TokenMeter 等包的解析路径后，在两版分别执行容量计算与 C7。

容量对照共 1,378 组。宿主预算包含 11 组常用窗口、零预留、耗尽窗口、精确剩余空间和最大安全整数边界，另外将 4096 窗口、512 预留、零余量配置的三个字段分别替换为负数、小数、NaN、Infinity 和超出安全整数的值。模型声明包括 8 组未声明或有效元数据，以及三个 Token 限制字段分别使用零、负数、小数、NaN、Infinity 和超出安全整数值的 18 组非法元数据。26 组宿主预算分别在无 options，以及 Token 和字节模式下的 26 组模型声明上执行 `inputLimits`。312 组成功值的四个字段完全一致，1,066 组失败的 SessionError 类型和消息一致。

从仓库根目录执行以下命令，153 项专项回归全部通过。

```sh
bun --no-env-file test examples/chatbot/DeepSeek.test.ts \
  test/agent/{context-budget,capacity,openai-responses,llm,model-compat,token-meter,compaction,reserve-task,session-persistence}.test.ts \
  test/architecture/dependencies.test.ts
```

[`ReserveTask.ts`](../examples/long-task/ReserveTask.ts) 的 18 组报告逐项与 [M3.3 基线](MODEL-PROVIDER-PLAN.md#m33-协议验收回归)一致。下表每格为摘要请求 / 摘要提交，两版实测相同。

| 摘要窗口 | 单份日志成本 | 1.0 倍 | 1.25 倍 | 1.5 倍 |
| -------: | -----------: | -----: | ------: | -----: |
|    32768 |       未报告 |  1 / 1 |   3 / 3 |  3 / 3 |
|    32768 |         1206 |  2 / 2 |   2 / 2 |  2 / 2 |
|    32768 |         1500 |  2 / 2 |   2 / 2 |  4 / 4 |
|     4096 |       未报告 |  3 / 1 |   9 / 3 | 11 / 3 |
|     4096 |         1206 |  6 / 2 |   6 / 2 |  8 / 2 |
|     4096 |         1500 |  7 / 2 |   8 / 2 | 12 / 4 |

两版各完成 378 次主模型请求、91 次摘要请求（其中 49 次分块和 21 次合并）、42 次摘要提交、378 次工具启动、360 次成功、18 次预期检查失败、18 次编辑。全部任务保留工单号并通过最终检查。12 组报告模拟输入用量的任务都复用了前缀，主模型输入超预算次数为零；其余 6 组未报告用量。所有调用使用本地 HTTP/SSE 或确定性的离线模型。

全仓 `bun --no-env-file run check` 通过，847 pass、14 skip、0 fail。B2 已完成验收。共享容量接口成为对话和摘要的统一计算入口，原有压缩阈值、用量指纹、错误和长任务行为已通过迁移前后对照。B3 的首个实施步骤是确定请求准备阶段的容量快照接口，使 ContextMessages 与后续 `PreStep` 预算消费者基于同一份模型目录和宿主配置。

### B3 Skill 目录使用请求级预算

1. 在首次准备模型请求前取得已选 `Model.Ref`、当前注册目录快照及宿主预算。由 Runtime 的准备入口把可选预算快照传给 ContextMessages；在同一逻辑 Step 的刷新和重试沿用快照。预算和调用都检查同一份 Provider 注册身份。预算配置由宿主/预算提供插件声明，兼容现有 automatic 配置；压缩关闭时宿主仍可显式提供预算。Runtime 仅暴露基础值与扩展入口，避免依赖高层 TokenMeter 或 WorkspaceTools。
2. Skill 目录以 `floor(available * 0.02)` 作为试验起点，采用共享计量规则，继续尊重显式 `maxCatalogBytes`。缺少有效 Token 预算时保留已有显式字节配置；启用动态预算后的默认 32 KiB 回退属于待落实的计划，原有未开启功能的目录行为保持兼容。
3. 稳定排序后先尝试完整目录，再预留所有可容纳的完整名称，剩余空间逐步分给描述，必要时附省略提示并省略条目。计量最终渲染内容（包括 JSON 转义、描述截断标记、外层提示）。比例和具体上限在测试小窗口、中文和大量短长混合描述后确认。目录额度属于可用输入的一部分。
4. 每个 Session/Step 使用相应目录的预算与可见集合，缓存键包含配额。沿用 ContextMessages 的增量协议，同一模型、权限和目录下多轮保持相同的内容。模型变化或权限变化时计算差异。普通新增和更新在可见目录累计预算耗尽后等待压缩重建，必要的撤回通知仍应返回。受配额限制而省略的条目继续支持获准的按名称显式调用。

需要明确容量快照在请求准备边界的落点，以及压缩后目录恢复与预算的先后顺序。B3 要通过实际调用和前缀指纹测试解决这些问题，先从目录消费者开始。

### B4 验证

- 未声明模型、仅有宿主配置、自定义字节计量、输入上限小于窗口、显式输出预留，以及 Provider 重绑。
- 200 个及更多 Skill、中文和长短混合描述、小窗口仅能展示部分名称、超长条目、显式选择未展示但可调用的条目。
- 多 Agent 和 Session 的独立预算，刷新、权限变化、模型切换、压缩后重新注入，普通目录增量累计开销和 Prompt Cache 前缀。
- 完整请求仍按共享 capacity 检查输入。用户输入、必要指令、当前工具证据由现有保护规则处理。复跑 C7，并用模型容量不同的合成目录任务核对调用和摘要次数。

## 取舍与置信度

| 参考                                      | 决策                                                             | 置信度和下一步                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| DSH 的已解析容量与 OpenCode 的输入上限    | 采用同一容量值，保留压缩策略的独立计算                           | 高；B2 直接复用当前公式验证                                        |
| Codex 的比例和逐级降级                    | 调整后采用，先按有效输入的 2% 试验                               | 高（源码行为），中（2% 适用性）；B3 验证小窗口和多语言目录         |
| Pi、OpenCode 和 DSH 的增量指令            | 采用现有 ContextMessages 的更新语义，再参考 Codex 的累计目录预算 | 高（生命周期和本地实验），中（压缩恢复时点）；B3/B4 检查前缀与更新 |
| Codex 的跨 Host、Cloud、Executor 预算分配 | 后置                                                             | 中；待多来源目录和实际容量冲突出现时验证                           |

源码版本已固定，未运行四个上游项目。局部渲染接口中没有发现窗口预算的项目，仍可能在其他扩展或宿主配置中另有限制。2% 是实验起点，最终要根据模型任务结果及目录命中行为确认。
