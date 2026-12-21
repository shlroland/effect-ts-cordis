# M2.1 模型目录、能力和请求预算

2026-12-17，仓库基线 `d45ed5b`。本文保留当时的调研和实验结果。后续已完成[静态目录注册与查询](MODEL-PROVIDER-PLAN.md#m222-目录注册与查询)。

**建议让 Provider 可选地声明模型目录，保留按 ID 直接调用的路径。** 宿主可以拿目录做选择提示，实际能否调用由当前路由的工厂判断。先验证静态目录和现有插件可以共存，再把模型限制接到预算与出站请求。本地 Responses 实验发现，宿主为摘要留出 256 个 Token 时，SDK 仍可发送 777 作为输出上限。

## 四个项目怎样决定模型能不能用

沿用 [M1 调研](MODEL-PROVIDER-RESEARCH.md)的固定提交，方便复核前后结论。以下是对应源码路径的行为，未运行上游项目，也没有把这些快照当作最新发布版。

| 维度       | Pi                                         | OpenCode                       | DSH                                           | Codex                                            |
| ---------- | ------------------------------------------ | ------------------------------ | --------------------------------------------- | ------------------------------------------------ |
| 选择入口   | 区分全部、可用、按 ID 查找                 | 显式会话选择在可用目录中查找   | 列表查询和精确解析是两个操作                  | 选择器和按名称取元数据分开                       |
| 目录未命中 | 普通查询可返回空，虚拟路由要求物理目标存在 | 显式选择不可用时检查授权或报错 | 由适配器决定，DeepSeek 有未列出模型的默认信息 | 部分路径会合成带来源标记的元数据                 |
| 容量       | 上下文窗口和最大输出                       | 上下文、可选输入上限、输出上限 | 窗口和默认输出量分开                          | 区分配置窗口、最大窗口、可用比例和压缩阈值       |
| 推理选项   | 按所选模型调整档位并映射                   | variant 可覆盖多项请求设置     | 校验可选档位和默认值，显式不支持时报错        | 元数据含默认档位和支持列表，构造请求时按模型解析 |
| 压缩       | 内置摘要先解析实际模型                     | 可选压缩模型，回退到当前模型   | 摘要可以单独指定路由和模型                    | 本地压缩使用本轮上下文中的模型信息               |

### Pi · `8a6ac30d`

[ModelRegistry](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-registry.ts#L64-L74) 的 `getAll`、`getAvailable` 和 `find` 面向不同查询。[虚拟模型路由](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-runtime.ts#L1063-L1109)会检查物理模型和凭据，并按实际目标调整 thinking level。新增自定义模型也可以[合并到已有 Provider 的目录](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/test/model-registry.test.ts#L291-L330)。

[模型声明](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/types.ts#L901-L918)有 `contextWindow` 和 `maxTokens`。[自动压缩](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/compaction/compaction.ts#L264-L270)以窗口减预留量判断。[内置摘要](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/agent-session.ts#L632-L654)先解析虚拟模型。[简单请求路径](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/api/simple-options.ts#L24-L58)从显式输出量或模型默认值出发，按输入估算和余量收紧。[Responses 编码](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/api/openai-responses.ts#L364-L397)还会检查协议兼容性和最小输出量。预算检查要覆盖最后一次转换。

### OpenCode · `216c0dd3`

[会话选择](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/runner/model.ts#L95-L124)对显式选择检查可用目录，缺省选择才依次尝试 Agent 偏好、上次使用和默认值。[variant](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/model-resolver.ts#L174-L205)是请求级覆盖，不能把所有 variant 都解释成推理档位。

[Model.Info](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/schema/src/model.ts#L179-L198) 分别保存 `limit.context`、`input` 和 `output`。[默认输出量](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/model-request.ts#L104-L113)扣除已测量输入和带余量的估算输入。[生成请求](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/model-request.ts#L482-L500)时主模型和压缩模型采用不同余量，后续 Hook 还能调整或移除限制。[压缩模型选择](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/compaction.ts#L283-L306)允许回退，输入窗口未知时不会仅因估算触发自动压缩。[压缩计算](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/compaction.ts#L1229-L1252)也处理输入上限小于总窗口的情形。

### DSH · `5cbf6b8d`

[目录与精确解析](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/src/index.ts#L700-L776)分开，[回归测试](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/tests/service.spec.ts#L705-L750)覆盖未列出的 ID。[DeepSeek 元数据](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek/src/model-info.ts#L64-L100)优先取模型配置，再取连接默认值。未列出的模型按文本处理。[准备请求](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek/src/adapter.ts#L36-L54)时仍可能被准入检查拒绝。返回描述不保证服务端接受请求。

[调用校验](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/src/index.ts#L907-L970)只在调用者未指定时补 `defaultMaxTokens`，并校验推理档位。它把元数据和实际发送绑定到同一次准备操作。[压缩预算](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/config.ts#L145-L197)先扣实际路由的输出预留，再扣压缩余量。[摘要调用](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/compaction/compaction-basic/src/summarizer.ts#L102-L140)优先使用独立配置，否则沿用会话路由，并显式传入 `maxTokens`。

### Codex · `c618b100`

[选择器](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/manager.rs#L291-L301)从目录生成预设并按授权过滤。[按名称解析](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/manager.rs#L742-L775)在显式 Provider 目录里精确匹配，默认目录还支持[前缀和命名空间匹配](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/manager.rs#L1316-L1389)。查不到时可保留请求的名称并标记 `Synthetic`，见[测试](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/manager_tests.rs#L918-L932)。该版本[合成的窗口](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/model_info.rs#L99-L139)是实现假设，不能拿来当其他供应商的能力承诺。

[配置覆盖](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/models-manager/src/model_info.rs#L17-L36)受最大窗口约束。[可用窗口与自动压缩阈值](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/protocol/src/openai_models.rs#L607-L630)分别计算，后者至多取解析窗口的 90%。[本地压缩](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/compact.rs#L908-L933)传入当前上下文的模型信息。[Responses 请求构造](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/client.rs#L1476-L1498)中能看到推理设置，未见显式 `max_output_tokens`。仅凭这处代码无法断定其他传输路径或服务端采用何种上限。

## 本仓库在 M2.1 时怎样执行

| 环节           | 值从哪里来                                                                                                                                                                   | 覆盖与校验                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 对话模型       | [Agents](../packages/agent-runtime/src/Agents.ts) 在创建时复制 `Model.Ref`，恢复会话时宿主重新指定                                                                           | [Llm](../packages/agent-runtime/src/Llm.ts#L47-L115) 在生成或消费流时通过当前 App 的路由解析工厂，传入模型 ID 和可选推理档位。没有目录查询接口                                                                        |
| 推理档位       | [DeepSeek 示例](../examples/chatbot/DeepSeek.ts#L42-L68)将省略和 `off` 映射为 `none`，另接受 `none/low/high/max`                                                             | 显式模型名或档位与 SDK 覆盖冲突会在发送前失败。Web 宿主还可能[从 DSH 补默认档位](../examples/mixed-runtime/WebAgent.ts#L163-L176)。这些规则仅描述本仓库的接入代码                                                     |
| 对话输入预算   | [压缩插件](../packages/context-compaction/src/ContextCompaction.ts#L70-L78)读取 `automatic`，手动压缩接受调用方预算                                                          | 可用输入为窗口减输出预留和余量。余量默认窗口的 5% 向上取整。超过可用量的 90% 时尝试处理，压缩目标为可用量的 75% 向下取整。刷新后仍超限会[阻止发送](../packages/context-compaction/src/ContextCompaction.ts#L351-L378) |
| 摘要模型与预算 | [独立配置](../packages/context-compaction/src/ContextCompaction.ts#L84-L117)给出路由、模型、窗口和输出预留。摘要没有继承对话档位                                             | [摘要目标](../packages/context-compaction/src/ContextCompaction.ts#L149-L181)取 `maxSummaryTokens`（缺省 4096）、摘要输出预留和保留历史后的剩余目标空间三者最小值。分块可再收紧                                       |
| 请求与返回     | [请求选项](../packages/agent-runtime/src/Llm.ts#L47-L74)未传通用输出上限。[SummaryBudget](../packages/context-compaction/src/ContextCompaction.ts#L221-L237)只在单次摘要生效 | 摘要目标写入提示词，收到文本后再次计量并检查停机原因、工具调用和长度。SDK 的 `max_output_tokens` 可独立覆盖                                                                                                           |

[Chatbot](../examples/chatbot/Run.ts#L9-L19) 使用 [DEEPSEEK_MODEL](../examples/chatbot/DeepSeek.ts#L25-L32) 或缺省的 `deepseek-flash`，工厂用请求中的 `model.id` 构造实际模型。[默认 profile](../examples/chatbot/profile.toml) 没有加载自动压缩插件。

[长任务示例](../examples/long-task/Task.ts#L198-L235)让同一模型承担两个角色，对话窗口用 16384，摘要窗口默认 32768。两者都是宿主策略。压缩插件可以先于路由注册启动，因此不能在插件构造时要求所有 Provider 已就绪。[TokenMeter](../packages/token-meter/src/TokenMeter.ts#L18-L24) 还允许自定义字节计量，不能把字节数直接传给以 Token 为单位的 API。

## 两组本地实验

Bun 1.4.4，Effect 与 `@effect/ai-openai` 4.1.4。实验使用临时脚本，未修改运行时，未连接外部模型。

### 目录缺失与工厂准入

从[本地 profile](../test/agent/fixtures/local-provider/profile.toml)启动，使用空 ConfigProvider。实验宿主只展示 `chat`。现有[工厂](../test/agent/fixtures/local-provider/Provider.ts)没有声明任何目录，直接按 ID 处理。此实验验证现有调用路径与宿主列表相互独立，尚未验证未来的目录 API。

| 输入               | 观察                                             |
| ------------------ | ------------------------------------------------ |
| 列表内 `chat/high` | `agents.create` 后流式返回 `chat high`           |
| 列表外 `brief`     | 直接调用 `llm.generate` 返回 `summary brief`     |
| 未知 ID `unknown`  | 工厂返回 `Unknown local model: unknown`          |
| `chat/low`         | 工厂返回 `Unsupported reasoning effort for chat` |

### 输出预留是否进入请求

复用 [DeepSeek 测试的本地 HTTP 服务](../examples/chatbot/DeepSeek.test.ts#L10-L65)。把示例工厂注册为 `local`，每轮新建内存会话，用 `AgentLoop.runTurn` 发送 `"keep job #1. ".repeat(50)`，随后手动调用 `ContextCompaction.compact`，设置 `keepRecentTurns = 0`。服务返回 `OK`，分别在两次调用外层应用相同的 `OpenAiLanguageModel.withConfigOverride`，记录请求体。

| 路径             | 窗口 / 预留 / 可用输入 | 实际档位 | 默认出站上限 | 覆盖 42 | 覆盖 777 |
| ---------------- | ---------------------- | -------- | ------------ | ------- | -------- |
| 流式 `chat/high` | 4096 / 512 / 3379      | high     | 字段缺省     | 42      | 777      |
| 非流式 `brief`   | 2048 / 256 / 1689      | none     | 字段缺省     | 42      | 777      |

三次摘要的 `maxSummaryTokens` 与观测到的 `SummaryBudget.limit` 均为 96。另将服务端摘要固定为 388 个 ASCII 字符，忽略请求上限。本地估算为 97，三次均因超过 96 被拒绝，会话记录逐项未变。该负例只测本地校验，不能据此判断供应商会否遵守上限。

可复跑的现有回归命令为 `bun --no-env-file test examples/chatbot/DeepSeek.test.ts test/agent/{llm,model-compat,compaction,openai-responses,token-meter}.test.ts`。75 项通过。这些用例覆盖相关基础行为，以上组合实验需在确定 M2 语义后转为正式用例。

## 对 effect-ts-cordis 的建议

### M2.2 先加可选静态目录

借鉴 DSH 的查询边界和 OpenCode 的限制字段。沿用 [Model.Ref](../packages/agent-runtime/src/Model.ts) 做请求选择。下列为拟议接口，字段在实现时由 Effect Schema 推导。

```ts
// Model.ts
export interface Info {
  readonly id: Id
  readonly name?: string
  readonly contextWindow?: number
  readonly maxInputTokens?: number
  readonly maxOutputTokens?: number
  readonly reasoningEfforts?: ReadonlyArray<string>
}

// Host
const registerModels = Effect.gen(function*() {
  const company = Provider.Id.make("company")
  yield* llm.registerProvider(company, provider, {
    models: [{
      id: Model.Id.make("chat"),
      contextWindow: 32768,
      maxOutputTokens: 4096,
      reasoningEfforts: ["off", "high"]
    }]
  })
  return yield* llm.listModels(company)
})
```

- 目录挂在同一条注册记录上。两参数注册继续有效，已注册但未声明目录时返回空列表。未知路由沿用 `LlmError`。查询不创建客户端、不访问网络。目录只描述可展示的模型，未列出的 ID 仍交给工厂。
- 同一路由内校验重复 ID、正安全整数上限、空白或重复档位。省略档位列表表示未知，空列表表示明确不接受显式档位。列表描述宿主可传的值，协议别名转换留在适配器。没有声明上限时不填猜测值。
- 在注册时复制并冻结声明，校验失败不写入。沿用每个 App 的注册表和插件 Instance 的 Scope，卸载时一起移除。目录读取不延长注册寿命，延迟消费流仍在消费时查找当前路由。验证两个 App、重名失败、卸载重绑、旧插件、只列出部分模型和外部突变。
- 首版不强制为未列出模型补元数据。隐藏列表项不会禁用模型，准入限制由 Provider 执行。如需在请求前取得未列出模型的限制，再研究按 ID 精确解析，使用一次调用内的一致配置，避免查询后路由已被替换。

### M2.3 再接入预算和出站限制

1. 对话和摘要分别按自己的 `Model.Ref` 取限制。当前压缩插件在启动时计算阈值。引入模型能力后应在每次预算检查时使用当前注册信息。若检查后到消费前发生重绑，重新校验或返回可识别错误，避免把旧窗口用于新工厂。不要持有全局客户端或提前解析尚未消费的 Stream。
2. 在 Token 单位下，宿主窗口可以更小。建议对已知窗口取较小值，先扣输出预留和安全余量，再与已知输入上限取较小值。没有模型声明时沿用现有显式预算。自定义字节计量继续使用宿主的字节预算，禁止和 Token 上限直接相减。
3. 区分 Provider 声明的最大输出、宿主预算预留和单次请求上限。建议单次上限放在 `LlmRequest` 的可选字段，沿调用选项传给适配器。需要单独声明适配器是否接受请求上限，不能从模型的最大输出值推断。请求显式要求的值超过已知上限或预留、与 SDK 覆盖冲突、适配器无法执行时，在发送前给出具体错误。旧调用没有显式要求时先保持兼容，单独决定何时启用自动上限。
4. 摘要文本目标不直接等同于输出 Token 上限。保留返回后的文本长度检查，单独验证包含推理 Token 的响应、`length` 停机、分块与合并。沿用 [M1 的用量指纹](adr/0009-model-reference.md)，避免把纯展示字段或目录更新写入 JSONL。
5. 用本地 HTTP 服务固定两种模型不同窗口、不同档位、缺失声明、超限与 SDK 冲突。检查实际出站字段、失败时的零请求或零摘要提交，以及取消和工具不重放。最后复跑 [C7 的 18 组对照](MODEL-PROVIDER-PLAN.md#m135-离线验收)。

失败语义沿用现有分层。注册冲突、路由不存在、工厂拒绝选项都走 `LlmError`。模型选择错误应保留原始原因，避免误触发上下文溢出重试。实际超出可用输入时才进入现有压缩与重试流程。取消由调用方的 Scope 管理。目录查询不派生常驻 Fiber，注销行为沿用 [M1 的在途请求测试](../test/agent/openai-responses.test.ts)。

### 取舍与置信度

| 决策                                                    | 依据与下一步                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 采用 DSH 的发现与调用分离                               | 高。当前无目录插件已能同时服务两个 ID。先补作用域和部分目录测试                              |
| 调整后采用 OpenCode 的三类限制、Pi 的按实际目标计算预算 | 高。完整窗口和输入上限需要分别处理。输出上限如何映射到推理模型仍需逐协议验证                 |
| 借鉴 Codex 区分元数据来源，拒绝照搬合成窗口常数         | 高。首版只区分显式声明与未知。不能用客户端假设替代供应商事实                                 |
| 暂缓远程发现、动态缓存、自动换模型、独立目录服务        | 中。待出现第二种协议或必须联网解析的 Provider 后，再测刷新失败、取消、凭据切换与跨请求一致性 |
