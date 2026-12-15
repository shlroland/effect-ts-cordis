# 上下文管理调研：请求用量与长回合压缩

调研日期为 2026-12-15，本仓库复验基线为 `c1bcb32`。本文为[功能路线](AGENT-FEATURE-PLAN.md)中的上下文管理验证保留源码依据与实验记录。现有压缩插件的行为和配置见[插件说明](../packages/context-compaction/README.md)，早期设计见[上下文压缩计划](CONTEXT-COMPACTION-PLAN.md)。

本文沿用本项目的术语。一次用户任务对应一个 Turn，同一 Turn 可以包含多次模型请求。每次请求及其关联的工具执行构成一个 Step。上游源码中的 turn 有时只指其中一次模型响应。

## 核心发现

在全新的 Session 中，工具结果可以在第一个 Turn 结束前耗尽输入预算。当前插件只允许摘要覆盖已结束的 Turn，即使把 `keepRecentTurns` 设为 0，也找不到可以压缩的范围。调整估算器能改变触发时间，无法改变压缩边界。

后续设计需要分别回答两个问题。

- **C1 用量分析**。下次请求预计占用多少窗口，哪些内容已由模型计量，哪些还需要估算？
- **C3 长回合恢复**。如果当前任务还在执行，哪些已完成的步骤可以安全缩减，下一次模型请求需要保留什么？

## 本仓库的行为与实验

### 请求如何超限

1. [AgentLoop 组装请求](../packages/agent-runtime/src/AgentLoop.ts#L81-L117)时读取 `session.contextHistory`，加入当前输入、系统指令和工具定义，再等待 `PreStep`。刷新请求时复用本步的系统指令和工具快照，不重复领取输入。
2. 实验时压缩插件序列化 prompt 与工具定义，按 UTF-8 字节数估算。C1.1 将这套默认规则移至 [TokenMeter](../packages/token-meter/src/TokenMeter.ts)，[压缩插件](../packages/context-compaction/src/ContextCompaction.ts#L59-L88)继续计算可用预算。启用自动压缩后，输入预算等于上下文窗口减去输出预留和安全余量。默认安全余量为窗口的 5%，超过可用输入的 90% 开始尝试压缩，摘要目标按 75% 计算。
3. [范围选择](../packages/context-compaction/src/ContextCompaction.ts#L104-L128)只考虑 `turn-ended`。找不到候选时返回 `no-eligible-prefix`。[Session 回放](../packages/agent-runtime/src/Session.ts#L262-L314)还会检查摘要覆盖位置对应已结算的 Turn，且没有未配对的工具调用。只放宽插件的选择条件会导致核心拒绝该记录。
4. [自动压缩钩子](../packages/context-compaction/src/ContextCompaction.ts#L266-L311)重新计量。请求仍超过输入预算时，当前 Step 在调用模型之前就会收到 `context-overflow`。已收到模型输出或已接纳工具调用的步骤另有重试保护。

### 首个 Turn 连续调用八次工具

复用了[压缩测试中的模拟模型和插件装配](../test/agent/compaction.test.ts#L32-L111)。下列结果来自独立的临时实验，基线测试文件提供了复用所需的辅助函数。每组使用新的内存 Session，不预先写入历史。

- 开启自动压缩，设置 `contextWindow = 16384`、`outputReserve = 2048`。扣除默认安全余量 820 后，可用输入预算为 13,516。实验未设置 `maxSteps`。[AgentLoop](AGENT-LOOP.md) 自 `4e69056` 起默认不限步数，显式上限包含最终文字回复。
- 调用 `loop.runTurn`，输入为 `Sample 8 times`。主模型前八次请求各产生一次 `sample({})` 调用，调用 ID 从 `call-1` 到 `call-8`。第九次返回 `Done`。工具每次返回指定字节数的 ASCII 字符 `a`。
- 模拟摘要模型返回 `Earlier progress`。独立统计主模型请求、工具执行和摘要调用次数。对照估算器采用 `Math.ceil(text.length / 4)`，仅用于观察估算方式对触发时机的影响。

| 单次结果 | 估算方式     | 保留已结束 Turn 数 | 主模型请求 | 工具执行 | 摘要调用 | 结果              |
| -------- | ------------ | -----------------: | ---------: | -------: | -------: | ----------------- |
| 128 B    | UTF-8 字节数 |                  2 |          9 |        8 |        0 | 完成              |
| 4 KiB    | UTF-8 字节数 |                  2 |          3 |        3 |        0 | 第 4 次请求前超限 |
| 4 KiB    | UTF-8 字节数 |                  0 |          3 |        3 |        0 | 第 4 次请求前超限 |
| 4 KiB    | 字符数除以 4 |                  2 |          9 |        8 |        0 | 完成              |
| 16 KiB   | 字符数除以 4 |                  2 |          4 |        4 |        0 | 第 5 次请求前超限 |

在合入 `4e69056` 后重跑，五组结果与原基线 `c0a8838` 一致。三组失败都返回 `context-overflow` 和 `Context remains over budget`。五组的摘要调用次数均为 0。实验验证了本地预算检查和压缩边界，尚未验证真实模型的 Token 数、摘要质量或任务完成率。重复字符也不能代表代码、中文或日志的分词分布。

### 单独验证步数上限

为隔离窗口大小的影响，另将 `contextWindow` 提高到 100,000，沿用默认估算器和每次 128 B 的工具结果。未设置 `maxSteps` 时，49 次工具调用和第 50 步的最终回复均成功，摘要调用为 0。此次对照只验证默认步数行为。另见 [finish-step 与显式上限测试](../test/agent/agent-loop.test.ts#L415-L444)。

## 四个上游实现

以下链接固定到调研时阅读的提交。对比依据为源码和上游测试用例，未运行四个上游项目的完整测试。

| 维度                 | Pi                       | OpenCode                     | DSH                        | Codex                            |
| -------------------- | ------------------------ | ---------------------------- | -------------------------- | -------------------------------- |
| C1 计量起点          | 最近有效 Usage           | 当前 Provider 的可用计量     | 校验请求配置后确定基准     | 最近一次服务端计量及其覆盖位置   |
| 新增内容             | 估算后续消息             | 单计本地工具结果等未计量消息 | 计算模型可见内容的增减     | 估算未报告内容，按需修正推理用量 |
| C3 检查时机          | 工具结束后、下一次响应前 | 每次请求准备阶段             | 步骤之间、模型切换及溢出时 | 采样后判断任务是否需要继续       |
| 与本项目最相关的机制 | 当前任务前缀摘要         | 用量分类、缩减摘要输入       | 先裁剪再计量、校验工具配对 | 同一 Turn 内压缩后继续           |

### Pi · `8a6ac30d`

- [计量与失效判断](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/compaction/compaction.ts#L137-L268)跳过中断、错误和全零用量。最近有效 Usage 覆盖此前内容，新增消息单独估算。编辑或压缩改变了历史时，需要检查旧计量是否仍可用。
- [下一次响应前的检查](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/agent-session.ts#L988-L1010)允许一次用户任务中途压缩。[配置说明](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/docs/compaction.md)区分触发预留量和近期保留量，默认分别为 16,384 和 20,000 Tokens。
- [切点选择](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/compaction/compaction.ts#L433-L503)从尾部累计用量。保留区不能从孤立的工具结果开始。[相关测试](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/test/compaction.test.ts#L353-L420)覆盖末尾工具结果单独超出保留预算的情况。
- 若切点位于任务中间，[前缀摘要](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/compaction/compaction.ts#L931-L1021)单独提取原始请求、已有进展和后续所需信息，再与更早的历史摘要合并。

### OpenCode · `216c0dd3` · 2.5.1

- [请求计量](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/compaction.ts#L1188-L1275)区分 `measured` 和 `estimated`。模型已生成的工具调用可能已计入 Usage，本地随后产生的工具结果仍需估算。找不到可用计量时，估算系统内容、工具定义和消息。[分类模块](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/context-usage.ts)可供宿主分析各类来源的占用。
- [模型请求循环](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/runner/llm.ts#L313-L343)在请求前检查，压缩成功后重新加载上下文。[摘要输入缩减](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/compaction.ts#L749-L825)依次尝试缩短工具输出、移除输出、保留用户内容和省略较旧交互，保护最新交互。这条路径解决的是摘要请求自身过大，与日常工具结果裁剪的触发点不同。

### DSH · `5cbf6b8d` · 0.3.0-rc.2

- [TokenMeter](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/token-meter/src/index.ts#L135-L190)通过会话日志重建计量。请求配置匹配时比较上次 Usage 与当时的估算，采用较保守的基准，再加上可见内容的变化量。配置不匹配时重新计量。[服务说明](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/token-meter/README.md)区分累计用量、当前窗口占用和分类统计。
- [主动压缩流程](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/index.ts#L345-L399)达到阈值后先调用可选的[工具结果裁剪插件](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-tool-result-pruner/README.md)。它保留头尾并标记省略部分，原文留在日志中。重新计量后若已低于阈值，就省去摘要调用。Provider 已明确拒绝请求时另有溢出恢复路径。
- [范围选择](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/region.ts#L117-L156)排除系统消息，从尾部累计保留量，遇到不完整的工具调用组就向前移动切点。[范围校验](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/region.ts#L345-L363)检查两端的工具配对，避免覆盖仍在执行的步骤。

### Codex · `c618b100`

- [历史用量计算](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/context_manager/history.rs#L1383-L1418)保存服务端计量已覆盖的历史位置。后续请求缺少可用 Usage 时，仍估算新增内容，并根据已有计量是否包含推理用量进行修正。[相关测试](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/context_manager/history_tests.rs#L1191-L1245)覆盖用户消息和工具输出。
- [回合执行逻辑](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/session/turn.rs#L780-L895)在采样后综合判断工具后续工作、排队输入与窗口压力。启用自动压缩时，任务仍需继续且满足条件就可以进入 `MidTurn` 压缩，随后由同一回合继续执行。

## 对本项目的建议与待验证项

下列内容是候选方案。包名、接口、压缩记录格式和阈值仍待决定。

1. **C1 先统一计量口径**。考虑独立的 `@etsc/token-meter` 原生插件，让压缩与宿主统计共用计量。Runtime 提供请求和用量事实，保持单向依赖。[当前 finish 处理](../packages/agent-runtime/src/AgentLoop.ts#L175-L213)只记录流是否结束。后续可关联 Provider、模型、会话位置、Turn、Step 与 Usage，分别展示当前占用和累计消耗。对缓存和推理字段先统一口径，防止重复相加。
2. **C1 验证计量失效条件**。上次 Usage 为 12,000，随后新增两条估算为 2,000 和 3,000 的工具结果，如果请求前缀保持一致，下次输入约为 17,000。更换模型、修改系统指令或工具定义、历史回退、裁剪和压缩后，优先重新估算。系统指令与 Skills 已经合并到系统提示时，单独归因需要保留来源信息。
3. **C2 先做低成本裁剪**。保留各工具自身的输出限制。接近预算时，优先缩减模型可见的旧工具结果并重新计量。保持调用 ID、失败状态和必要的诊断信息，验证省略内容如何重新获取。原始记录供 Session 和 Headless 使用。已裁剪的前缀应保持稳定，避免后续请求反复改写同一段内容，影响 Prompt Cache。
4. **C3 支持回合内的安全切点**。优先复用已结算 Turn 边界。当前 Turn 过长时，允许覆盖已经完整提交且工具全部结算的 Step。禁止拆开并行工具组。选择范围与 Session 提交、回放共用同一套校验。保留最近步骤，并核对原始任务、用户插话、约束和已完成工作能否延续。旧摘要记录的兼容性需要单独验证。
5. **C3 保留恢复约束**。复用现有 `PreStep`、`RequestError` 和 `refreshRequest`。取消、卸载或快照过期时不提交部分摘要。模型请求重试不能重跑工具，也不能重复插入输入。若固定内容或受保护部分已经放不进窗口，应明确报告原因并停止重试。
6. **C4 做端到端验证**。将首回合实验转为回归用例，再覆盖并行调用、连续压缩、重启、回退和中断。长任务测试应分别覆盖默认不限步数和显式设置 `maxSteps` 的行为。最后用真实 Provider 比较估算与实际 Usage，检查压缩后是否仍满足任务约束、是否重复执行有副作用的工具。

后续再评估精确分词器、动态 Token 配额、后台预压缩和 Provider 原生压缩。跨会话记忆独立规划。本文的实验结果只支持对本地预算和边界行为的判断。
