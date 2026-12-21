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
const resolveCapacity = Effect.gen(function*() {
  return yield* ContextBudget.resolve(budget, {
    unit: meter.unit,
    model: info
  })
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

#### 上游实现对照

2026-12-18 复核 B1 固定提交的请求入口与重试路径。下面的结论来自源码阅读。

- **Pi `8a6ac30d`。** 继续生成时刷新结构化 Prompt section，只提交发生变化的 section。用户选择虚拟模型时，`prepareRequest` 根据本次输入和失败记录选择实际路由，因此重试可能选择另一模型。输出上限在请求侧根据预计输入和安全余量收紧。 [请求路由](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/agent-session.ts#L876-L931) · [section 差量](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/agent-session.ts#L1880-L1894) · [输出上限](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/api/simple-options.ts#L25-L59)
- **OpenCode `216c0dd3`。** `SessionRunner.prepareContext` 等待插件激活，选择当前模型和指令。重试再次运行准备和加载流程，压缩完成后也会重新加载上下文。B3 可以沿用类似的准备、检查、发送阶段，在重试时通过 `expectedCatalog` 校验原注册。 [准备与重试](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/runner/llm.ts#L274-L340)
- **DSH `5cbf6b8d`。** `preStep` 先记录本次模型选择。每次尝试将同一个 `decision.selection` 交给 `prepareRequest`，重新解析调用参数和 Adapter，后续钩子不能更改选中的模型和推理级别。模型切换时，压缩按目标窗口和预留计算历史压力。Skill 目录以可见历史的 digest 去重，变化时追加替换目录。 [Step 准备](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent-loop/src/agent.ts#L286-L312) · [重试](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent-loop/src/agent.ts#L423-L445) · [调用解析](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent-loop/src/agent.ts#L594-L634) · [模型切换压缩](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/index.ts#L191-L217) · [目录更新](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/skill/tool-skill/src/index.ts#L248-L283)
- **Codex `c618b100`。** grouped 目录从本步的 `ModelInfo.resolved_context_window()` 取得 2% 配额。普通流式重试在同一 `StepContext` 下重新捕获历史。grouped 更新扣除当前窗口已发送的目录开销，撤回和恢复通知可以超出目录剩余额度，已展示条目的描述长度上限保持稳定。完整 World State 重建时重新分配目录。 [本步目录](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/extension.rs#L261-L315) · [流式重试](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/session/turn.rs#L2261-L2315) · [目录增量](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/ext/skills/src/prompt_catalog/world_state.rs#L228-L275)

B3.1 采用 DSH 的 Step 生命周期，并复用本项目的 Provider 注册身份校验。B3.2 借鉴 Codex 的名称优先渲染，试验配额以扣除输出预留、余量及模型输入限制之后的 `available` 为基数。B3.3 建议验证已展示条目的描述长度分配能否跨普通增量保持稳定。其他条目新增或移除时，原描述应避免因重新分配而产生额外的替换消息。目录预算和完整请求的容量验收仍以本项目的离线用例为准。

#### B3.1 在组装请求前解析容量

`AgentLoop.runStep` 在首次 `buildRequest(true)` 前解析一次预算，保存选中的 `Model.Ref`、Provider 的 `Model.Catalog` 引用、`ContextBudget.InputCapacity` 和当前文本估算器。`PrepareContext` 读取可选的 `budget` 视图，`ModelStep` 持有完整快照供自动压缩使用。快照随逻辑 Step 销毁，刷新和单次溢出重试继续引用它。下一步重新读取模型、目录和配置。模型和容量快照留在 Runtime 内存，目录仍通过 `ContextMessage` 进入会话。 [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts) · [ContextMessages](../packages/agent-runtime/src/ContextMessages.ts)

```ts
interface PrepareBudget {
  readonly capacity: ContextBudget.InputCapacity
  readonly estimateText: (text: string) => Effect.Effect<number, SessionError>
}

// AgentLoop resolves and pins this once per logical step.
const prepareStep = Effect.gen(function*() {
  const snapshot = yield* ContextBudgets.resolveStep(llm, { session, model, maxOutputTokens })
  const messages = yield* contextMessages.prepare({
    sessionId: session.id,
    history,
    ...(snapshot === undefined ? {} : { budget: snapshot.view })
  })
  return { snapshot, messages }
})
```

- **配置来源。** Runtime 的 `ContextBudgets.register(llm, policy)` 以 `Llm` 实例为键管理注册，Scope 关闭时注销。Profile loader 分别挂载 Runtime 和压缩插件的图，共用一个 `Plugin.effect` 节点只能在图合并时去重，所以实现采用与 `Llm` 实例关联的 WeakMap 注册，兼容独立手动压缩和自定义 `Llm` 服务。启用 `ContextCompaction.automatic` 时由压缩插件注册现有 `RequestBudget` 和实际使用的 `TokenMeter` 文本估算函数，适用范围沿用自动压缩现有条件。只配置手动压缩或未安装压缩时，宿主可以显式注册，并按 Session 和 `Model.Ref` 选择预算。每个 `Llm` 实例接受一个策略，重复注册报错。Runtime 和 Skills 通过 `estimateText` 使用同一个计量器。 [ContextBudgets](../packages/agent-runtime/src/ContextBudgets.ts) · [TokenMeter](../packages/token-meter/src/TokenMeter.ts) · [ContextCompaction](../packages/context-compaction/src/ContextCompaction.ts)
- **模型与错误。** 有适用策略时，先将现有 `pinCatalog` 提前到组装前，按选中模型 ID 查找元数据，再执行 `ContextBudget.resolve` 和 `checkOutputReserve`。目录中找不到模型或该条目缺少窗口时采用宿主数据，独立输入上限仍适用。配置无效或输入容量耗尽时，在提交 context batch 前返回 SessionError。自动压缩继续只处理支持 `commitCompaction` 的 Session。仅为目录配置预算的宿主获得同样的容量和输出预留校验，完整请求的压缩与溢出恢复由已挂载的压缩插件处理。
- **分派与压缩。** 有快照的请求沿用 `LlmRequest.expectedCatalog` 校验注册身份。中途 Provider 被替换时本步骤返回既有的 registration changed 错误，下一步读新目录。自动压缩在 `PreStep`、压缩执行和 `RequestError` 中从快照计算阈值，摘要模型照旧解析自己的窗口。手动压缩按显式预算走原入口。未声明预算的 Step 继续按需调用 `pinCatalog`。 [Llm](../packages/agent-runtime/src/Llm.ts) · [ContextCompaction](../packages/context-compaction/src/ContextCompaction.ts)

B3.1 已接入上述流程。Step 快照同时保存预算策略的身份，自动压缩监听器仅使用自身策略解析出的容量。模型、容量视图在 Step 内冻结。`PrepareContext.budget` 暴露文本估算和容量，`ModelStep.budget` 保留模型、目录和策略。新增 4 项用例验证同一步刷新及溢出重试复用快照、下一 Step 更新预算、Scope 注销与实例隔离、非法预算在 context 准备前失败、准备期间 Provider 重绑拒绝分派。原有自动压缩用例增加计量器复用检查。全仓检查通过，851 pass、14 skip、0 fail；C7 的 18 组离线回归全部满足原有基线断言。

#### B3.2 目录配额和渲染

通过 Skills 配置 `dynamicCatalogBudget = true` 启用以下规则。2% 为首版固定试验值，后续依据多语言和小窗口的实验决定是否开放配置。

| 配置                          | 目录额度                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| 动态预算关闭或省略            | 沿用现有 `maxCatalogBytes`，省略时按当前行为生成完整可见目录                               |
| 动态预算开启且 Token 快照可用 | `floor(available × 0.02)` Token，显式 `maxCatalogBytes` 作为同时生效的 UTF-8 上限          |
| 动态预算开启且字节快照可用    | 按快照计量 `floor(available × 0.02)` 字节，并执行 `maxCatalogBytes ?? 32768` 的 UTF-8 上限 |
| 动态预算开启且快照缺失        | `maxCatalogBytes ?? 32768` 字节                                                            |

例如 B2 的有效输入 5,000 Token 产生 100 Token 目录额度。取整为零时本次没有普通目录额度。缺少模型元数据但宿主可解析出 Token 容量时，继续使用比例。计量失败沿用 `SessionError`，字节回退用于缺少快照的情况。

1. 从目录中筛选获准且 `autoinvoke` 的 Skill，按名称固定排序。目录条目保留完整名称，名称即可供 `skill` 工具定位。目录省略只影响展示，精确工具调用和 `/skill` 仍按各自权限处理。 [Skills](../packages/workspace-tools/src/skills/Skills.ts) · [SkillCatalog](../packages/workspace-tools/src/skills/SkillCatalog.ts)
2. 尝试完整名称和描述。超额时先尝试容纳全部完整名称，再用统一的描述长度上限逐步分配剩余空间。按 Unicode 码点裁剪描述，加入省略标记后重新渲染。只放名称仍超额时，按固定顺序保留可容纳的完整名称，再给已选条目分配描述。首次展示或目录重建时，剩余空间足够才加省略提示。提示也占额度。
3. 用实际发出的 `<context>` 正文（含转义、描述截断标记、分隔和更新提示）计量。复用 `AgentPrompt` 的正文包装，使用快照的 `estimateText` 计比例额度，并用 UTF-8 长度检查字节上限。可以用有界二分寻找描述长度，每个被接受的候选均验证实际渲染开销，自定义估算器下以已验证的候选为准。请求级消息开销由完整请求计量负责。 [SkillInstructions](../packages/workspace-tools/src/skills/SkillInstructions.ts) · [AgentPrompt](../packages/agent-runtime/src/AgentPrompt.ts)

B3.2 已实现独立的 `budgetedSkillInstructions` 渲染函数。它接收可见 Skill、可选的 Step 快照、字节上限及条目实际显示格式，返回选中的条目、目录正文和省略数量。名称仍超额时按固定顺序尝试保留，遇到放不下的长名称后继续尝试较短条目。省略提示在名称和描述分配后用实际正文试算。6 项测试覆盖 240 条目录、中英文及 emoji、零额度、过长条目、双重上限、更新前缀和估算失败。B3.3 将接入历史余额和增量选择，并开放 `dynamicCatalogBudget`。 [渲染测试](../test/workspace-tools/skill-instructions.test.ts)

#### B3.3 可见历史、增量和压缩刷新

**以可见历史恢复状态。** 继续用 `source = "skill-catalog"` 与 `metadata.changes`，逐条恢复已发布的版本。扫描压缩投影中的目录消息，包括由 `context-batch` 展开的条目。按当前计量规则重计仍可见的历史正文，因此旧版 JSONL、换模型或换估算器都能计算余额。普通增量可用额度为目录上限减去累计开销，下限为零。每条消息的包装与部件分隔也计入目录开销。一次性 `/skill` 正文与工具调用结果仍由完整请求计量。

**增量提交。** 现有 `ContextProvider.prepare` 返回完整 Map，缺少键即被解释为移除。给需要预算的声明式 Provider 增加可选的增量规划入口，分别提供仍可自动展示的键、想展示的文本和普通增量的选取办法。ContextMessages 计算版本并渲染变更，AgentLoop 通过 `session.commitContext` 统一提交。被额度省略但仍具备展示资格的旧条目保留原版本。新增或替换只有实际进入 `ContextMessage` 才更新版本。被撤回权限、关闭自动展示或从目录删除的已发布名称生成撤回消息，即使普通额度用尽也发出，并计入后续历史用量。同一组输入和已提交版本产生空增量，原始消息前缀继续复用。 [ContextMessages](../packages/agent-runtime/src/ContextMessages.ts) · [Session](../packages/agent-runtime/src/Session.ts)

例如目录配额 100 Token，可见历史已经用了 84 Token。本次完整渲染的更新最多可花剩余的 16 Token。切到配额 67 Token 的模型后，普通增量额度为零，已显示且仍获准的条目继续留在历史。若同时有一个 Skill 被禁用，撤回仍然发出。原目录文字的成本持续计入，直到压缩移走相应消息。

**在压缩后的实际投影上重新准备。** 自动压缩成功后沿用 Step 快照，再读取提交后的可见历史。整轮压缩移走目录后对应额度可重新使用，轮内压缩保留的 context 照常扣除。保留现有 `refreshRequest`，由自动压缩的刷新入口额外提供基于 `TokenMeter.measure` 的完整请求检查。提交摘要后用新投影计量，沿用现有规则清掉旧用量基线。AgentLoop 用同一份准备结果试算两个请求候选，先检查包含全部增量的请求，超额时再检查暂缓普通目录增量后的请求。每个候选都包含当前系统指令、工具、历史和所需撤回消息。只提交通过检查的候选对应的 context batch。两个候选均超额即沿用现有压缩路径的容量失败。后续步骤按已提交版本重新计算。主动压缩刷新和溢出重试均覆盖这一检查。 [压缩边界](../packages/agent-runtime/src/CompactionBoundaries.ts) · [压缩刷新](../packages/context-compaction/src/ContextCompaction.ts)

**B3.3 实现。** `PlannedContextProvider.plan` 接收当前 PrepareContext 和从可见历史恢复的条目版本、正文和消息。返回 `eligible`、本次可发布的 `entries` 与可选目录省略提示。新元数据在 `metadata.changes` 的 version 之外保存已发布的 text，以便恢复原来的描述长度，兼容只有 version 的旧记录。已发布的名称及描述分配保持稳定，放不下的替换延后。真实撤回独立形成必要消息，静态 Provider 和显式输入处理器产生的消息也属于必要消息。 `ContextMessages.preparePlan` 返回全部消息和必要消息，`ModelStep.refreshRequestChecked` 在同一次准备结果上试算并提交接受的候选。后续进入队列的通知留给下一 Step。动态配置默认关闭。

新增 6 项离线测试覆盖旧目录版本与 context-batch 恢复、恰好用完余额、零余额删除及权限和自动展示撤回、稳定描述、目录外显式调用、JSONL 重开与请求前缀、压缩重发、单次准备及两种候选均超额，以及主动压缩和模型溢出重试。全仓检查通过，863 pass、14 skip、0 fail。C7 既有离线回归通过。 [Skills 测试](../test/workspace-tools/skills.test.ts) · [ContextMessages 测试](../test/agent/context-messages.test.ts) · [压缩测试](../test/agent/compaction.test.ts)

#### 实施顺序

| 阶段 | 交付与检查                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------ |
| B3.1 | 接入 Step 快照与 `automatic` 配置适配。验证快照早于 context prepare，刷新和重试复用，Provider 重绑拦截分派，下一步读取新目录。 |
| B3.2 | 完成独立的目录渲染和实际正文计量。验证 200 条以上、中英文和 emoji、小窗口只容纳部分名称、单条过长和双重上限。                  |
| B3.3 | 已接入可见历史余额、增量选取和压缩刷新试算，开放 `dynamicCatalogBudget`。验证零余额撤回、历史恢复、请求前缀及实际调用。        |

### B4 验证

| 阶段 | 验证内容                                                                                                                                                        | 验收结果                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| B4.1 | 装配 Runtime、Skills、TokenMeter 和 ContextCompaction。覆盖无模型元数据、宿主配置、自定义字节计量、输入上限、输出预留、Provider 重绑以及同 Session 的模型切换。 | 步骤中的容量和目录计量使用同一快照。多 Agent、Session 的目录余额独立，换模型后按新容量重计。                             |
| B4.2 | 使用 200 个以上含长短、中英文描述的合成 Skill，改变目录和权限，恢复 Session，触发自动压缩及溢出重试。                                                           | 记录展示数、历史目录开销、请求前缀、被暂缓的增量和真实撤回。获准但未展示的 Skill 可准确调用，完整请求遵守共享 capacity。 |
| B4.3 | 复跑 C7 的 18 组离线长任务，并对比静态目录与不同容量的动态目录任务。                                                                                            | 保留用户输入、必要指令及当前工具证据。记录任务结果、主模型及摘要调用次数、容量误判和重试次数。汇总与 B2 基线的差异。     |

先使用可重复的合成任务和固定模型响应完成综合验收，再依据离线结果决定真实模型实验的范围。

#### B4.1 容量、模型切换及隔离

通过真实插件装配 Runtime、JSONL、Workspace、Skills、TokenMeter 和 ContextCompaction。4 项集成测试核对出站 Prompt、PrepareContext 与 ModelStep 的快照身份，以及完整请求的计量结果。主模型切换时输入容量依次为 11,000、1,200 和 11,000 Token。小窗口的 24 Token 目录额度暂缓新增，切回后只追加新条目，后续同模型请求的前缀保持一致。另两个 Agent 使用独立 Session，小窗口目录按 24 Token 从空历史规划，大窗口可展示全部条目。

宿主预算 8,000、输出预留 1,000、余量 500。未声明模型的可用容量为 6,500 Token，声明输入上限的模型为 2,000 Token。自定义字节估算器下两者均为 6,500 字节。超出 Token 输出预留的请求在目录准备前失败。Provider 在准备期间重绑时旧请求被拒绝，下一次请求解析新目录，输入容量为 1,000。 [验收测试](../test/workspace-tools/catalog-budget.test.ts)

#### B4.2 大目录、变更及压缩

使用 240 个实际 SKILL.md，描述包含长短英文、中文和 emoji。3 项集成测试执行真实发现、工具调用、显式输入处理、JSONL 恢复和 ContextCompaction。

| 场景                                       | 输入容量（估算 Token） | 展示与开销                                                   |
| ------------------------------------------ | ---------------------: | ------------------------------------------------------------ |
| 初次请求                                   |                  5,000 | 9 个名称，占用 93 / 100 Token                                |
| 恢复会话，目录删除、关闭自动展示和权限撤回 |                  2,000 | 三项撤回后历史累计 152 Token，普通增量额度为零               |
| 相同目录的新会话                           |                  2,000 | 展示 3 个名称，包含新发现的条目                              |
| 主动压缩                                   |         10,000 → 1,600 | 初始展示 20 个名称，压缩后重建为 2 个，占用 25 / 32 Token    |
| 溢出重试                                   |                 10,000 | 初始展示 20 个名称；完整刷新候选超限后，本次暂缓所有目录条目 |

最后一个场景使用非加性的自定义估算器，令压缩摘要和重建目录出现在同一请求时超出窗口。摘要提交一次，下一次模型尝试成功，被拒绝的目录没有落盘。解除该实验条件后，下一 Step 恢复原来的 20 个名称。正常追加的请求前缀逐条相同，实际 skill 工具结果与显式输入均能载入获准但未展示的条目；撤权后的两种调用均失败。三项测试检查实际请求容量及可见历史，并验证没有重复提交目录更新。 [验收测试](../test/workspace-tools/catalog-budget.test.ts)

#### B4.3 长任务对照与回归

运行 `bun --no-env-file examples/long-task/CatalogTask.ts`。沿用 C7 的生成任务、固定模型响应、17 份日志和实际读写工具，额外装配 240 个 Skill 的静态或动态目录。每次重建项目和 Session。主模型输出预留为 2,048，摘要窗口为 32,768，摘要预留为 1,024。静态模式使用默认完整目录，动态模式使用有效输入容量的 2%。模拟模型输入总量沿用 C7 的 532 基础 Token 和每份可见日志 1,206 Token，另加目录 UTF-8 字节数除以 3 并向上取整。目录成本的除数是本实验的假设，生产估算器继续使用字节数除以 4。

| 主窗口 | 可用输入 | 目录模式 | 初始目录名称数 / 估算 Token | 主模型请求 | 摘要调用 / 提交 | 任务结果     |
| -----: | -------: | -------- | --------------------------: | ---------: | --------------: | ------------ |
|  8,192 |    5,734 | 静态     |                240 / 14,125 |          0 |           0 / 0 | 本地容量拒绝 |
|  8,192 |    5,734 | 动态     |                    11 / 112 |         21 |           4 / 4 | 完成         |
| 16,384 |   13,516 | 静态     |                240 / 14,125 |          0 |           0 / 0 | 本地容量拒绝 |
| 16,384 |   13,516 | 动态     |                    27 / 268 |         21 |           2 / 2 | 完成         |
| 32,768 |   29,081 | 静态     |                240 / 14,125 |         21 |           3 / 3 | 完成         |
| 32,768 |   29,081 | 动态     |                    59 / 580 |         21 |           0 / 0 | 完成         |

小窗口静态目录在首次请求前已超限，表中为准备并提交到历史的目录，未发送给模型。四组完成的任务均检查全部日志、准确保留原工单号和用户补充约束、只修改一次配置，并通过最后的检查。已发送请求的全量估算和模拟输入总量均在相应容量内，模拟 Provider 溢出和重试计数均为零。两组静态目录本地拒绝单独计数。32,768 窗口的主模型请求全量估算累计由 350,453 降至 155,707，减少约 55.6%。这是同一合成任务的请求计量对照，用于观察目录开销及压缩次数，模型的实际选 Skill 能力与真实摘要质量需要独立样本验证。

另复跑 `bun --no-env-file test test/agent/reserve-task.test.ts` 的 C7 全部 18 组组合。每组均为 21 次主模型请求、20 次成功工具执行、一次预期检查失败及一次编辑。摘要调用和提交数量逐组与 [B2 基线](#b23-验收) 一致。实际 Provider 的输入 Token 与本地字节预算属于不同单位。本轮同时修复字节模式下复用 Token 前缀导致的混算，独立计量及真实插件装配的离线用例均通过。 [长任务测试](../test/agent/catalog-task.test.ts) · [B4 集成测试](../test/workspace-tools/catalog-budget.test.ts)

B4 综合验收完成。新增 11 项离线验收及回归测试。全仓检查通过，874 pass、14 skip、0 fail。原有 C7 基线全部通过，B4 未增加付费模型调用。[阶段总结](CONTEXT-MANAGEMENT-SUMMARY.md)

## 取舍与置信度

| 参考                                      | 决策                                                             | 置信度和下一步                                                     |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| DSH 的已解析容量与 OpenCode 的输入上限    | 采用同一容量值，保留压缩策略的独立计算                           | 高；B2 直接复用当前公式验证                                        |
| Codex 的比例和逐级降级                    | 调整后采用，先按有效输入的 2% 试验                               | 高（源码行为），中（2% 适用性）；B3 验证小窗口和多语言目录         |
| Pi、OpenCode 和 DSH 的增量指令            | 采用现有 ContextMessages 的更新语义，再参考 Codex 的累计目录预算 | 高（生命周期和本地实验），中（压缩恢复时点）；B3/B4 检查前缀与更新 |
| Codex 的跨 Host、Cloud、Executor 预算分配 | 后置                                                             | 中；待多来源目录和实际容量冲突出现时验证                           |

源码版本已固定，未运行四个上游项目。局部渲染接口中没有发现窗口预算的项目，仍可能在其他扩展或宿主配置中另有限制。2% 是实验起点，最终要根据模型任务结果及目录命中行为确认。
