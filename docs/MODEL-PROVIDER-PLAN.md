# M1 让模型选择、用量计量和实际请求一致

目标是让宿主选定的模型和推理档位贯穿预算检查、前缀校验和 HTTP 请求。Chatbot、混合运行时和长任务继续使用 Effect AI 的 Responses 客户端。

M1 已完成。模型引用和兼容性决策见 [ADR 0009](adr/0009-model-reference.md)。[M2.1 调研](MODEL-CAPABILITIES-RESEARCH.md)已完成。建议 M2.2 先实现可选的静态模型目录。

| 步骤                | 依赖         | 改动范围                                                                                                                                                    | 合并前评审                     |
| ------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| M1.1 明确请求选择   | 当前开发基线 | `examples/chatbot/{DeepSeek,DeepSeek.test}.ts`、`test/agent/openai-responses.test.ts`                                                                       | 确认隐式换模型的调用将收到错误 |
| M1.2 收拢连接配置   | M1.1         | `examples/chatbot/`、`examples/mixed-runtime/WebRuntime.ts` 和相关测试                                                                                      | 确认非法配置的启动错误和默认值 |
| M1.2.4 统一模型引用 | M1.2.3       | `packages/agent-runtime`、宿主入口及相关测试                                                                                                                | 验证品牌类型和持久化兼容性     |
| M1.3 验证注册与恢复 | M1.2.4       | `test/agent/{llm,openai-responses,context-usage,model-compat,long-task-live,capacity-probe,reserve-task}.test.ts`、`test/architecture/dependencies.test.ts` | 沿用现有接口与交互             |

## 包和注册关系

现在的 [DeepSeek 工厂](../examples/chatbot/DeepSeek.ts) 属于私有示例包 `@etsc/chatbot-example`。调研时拟定的独立包名是 `@etsc/provider-deepseek`，M1 暂不拆包。它实现 [@etsc/agent-runtime 定义的 LlmProvider](../packages/agent-runtime/src/Llm.ts#L53-L56)，用 `@effect/ai-openai` 构造 Effect AI 的 `LanguageModel`。runtime 无需导入供应商 SDK。

[宿主](../examples/chatbot/Run.ts) 取得已有的 `Llm` 服务，由 `Model.make({ providerId: "deepseek", id: model })` 构造引用，再调用 `llm.registerProvider(ref.providerId, provider)`。`deepseek` 是本次注册的路由名。注册后，`Llm.generate` 和 `Llm.stream` 根据 `request.model.providerId` 找到工厂，传入模型和推理档位。注册作用域结束时，`Llm` 移除该路由。

## 选择由谁负责

- 宿主装配时解析连接地址、凭据和默认模型。连接使用一个 `OpenAiClient`，凭据仅在客户端构造时使用。
- [LlmRequest](../packages/agent-runtime/src/Llm.ts#L45-L58) 中的 `model` 是一个 `Model.Ref`，包含 `providerId`、`id` 和可选的 `reasoningEffort`。路由名可以是 `deepseek`、`task` 或 `probe`。不同部署使用不同路由名。暂不支持同名路由在恢复会话时切换到另一种计量方式。
- [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts#L212-L219) 在消费流之前计算[用量指纹](../packages/agent-runtime/src/ProviderUsage.ts#L26-L44)。[Llm](../packages/agent-runtime/src/Llm.ts#L88-L122) 随后按路由名解析工厂。工厂只能把已选参数转换为 SDK 表示。DeepSeek 将缺省和 `off` 映射为 `none`。指纹继续保留请求原值，语义等价的不同写法可能少复用一次前缀。
- 配置和请求都沿用现有入口。固定模型可由 Effect AI 的 `Model.make` 提供 Layer，但 [Effect AI 实验](EFFECT-AI-EXTENSIONS.md) 已验证，仅切换到 Model 仍允许实际请求与 ModelName 不一致。动态宿主保留 `Llm.registerProvider` 的重名检查和 Scope 释放。暂不增加注册表、模型缓存、透明降级或公开适配器包。

## M1.1 在发送前检查模型冲突

### 校验放在哪里

[DeepSeek 工厂](../examples/chatbot/DeepSeek.ts)每次解析模型时校验一次。沿用 `LlmRequest` 和 `LlmProvider`，不改 AgentLoop、用量指纹和 Session 格式。调用方要换模型或档位时，直接改请求，这样预算和用量校验也能看到新选择。

`@effect/ai-openai@4.1.4` 的 `OpenAiLanguageModel.make` 在 generateText 和 streamText 执行时才读取 Config。它先放入模型名和工厂配置，最后浅合并当前上下文的 Config。单独传 `reasoning.summary` 会替换整个 `reasoning`。上一次原型只比较有值的覆盖项，会漏掉显式传入的 `undefined`。

1. 保留现有 Schema。请求缺省或为 `off` 时使用 `none`，接受 `none | low | high | max`。非法档位沿用现有错误路径。
2. 在解码成功后、调用 `OpenAiLanguageModel.make` 前读取当前调用的 Config。注册时只捕获客户端。流式调用在消费流时执行检查。
3. 按 SDK 的顺序计算模型和档位。先检查模型，再检查档位。冲突只报告字段名，不附加配置、凭据或 `reason`。这样上下文管理不会把它当作窗口溢出或输出超限。
4. 通过后将原始工厂配置交给 SDK。其余参数仍由 SDK 处理。不要回写 Config、修改请求或自行重试。

### 预期行为

下表固定请求为 `m-a/low`。HTTP 次数按每次 generate 或 stream 单独计数。

| 调用上下文中的覆盖                                                              | 预期结果                               | HTTP 次数 |
| ------------------------------------------------------------------------------- | -------------------------------------- | --------- |
| 无覆盖，或同值 `model: "m-a"`                                                   | 保持 `m-a/low`                         | 1         |
| `max_output_tokens: 42`                                                         | 保持模型和档位，传递上限               | 1         |
| `reasoning: { effort: "low", summary: "auto" }`                                 | 保持档位，传递 summary                 | 1         |
| `model: "m-b"` 或显式 `model: undefined`                                        | model 冲突                             | 0         |
| `reasoning: { effort: "high" }`                                                 | reasoning.effort 冲突                  | 0         |
| `reasoning: { summary: "auto" }`、`reasoning: {}` 或显式 `reasoning: undefined` | 原档位消失，报告 reasoning.effort 冲突 | 0         |

对缺省档位也要求发送明确的 `none`。省略这个字段会把行为交给网关默认值。M1.1 只检查模型名和推理档位，不保证任意 SDK 配置或 HTTP 中间件改写后的整个请求都能由指纹表示。

### 离线验收

- [x] 在 [DeepSeek 测试](../examples/chatbot/DeepSeek.test.ts) 启动本地 Responses 服务。修改前，冲突请求可以取得成功回复。修改后，六种冲突在 `Llm.generate` 和 `Llm.stream` 中都返回 `LlmError`，服务端收到零次请求。成功路径分别验证 JSON 和 SSE。
- [x] 覆盖缺省、`off`、四个合法档位和不支持的档位。流在消费时读取配置。同值覆盖可以附带 summary，单独覆盖 summary 会移除档位并触发错误。
- [x] 并发执行一次冲突的 AgentLoop 回合和一次正常请求。服务端只收到正常请求，冲突会话只有回合开始、用户消息和回合失败的记录。保持消息不变，显式修改模型或档位，核对请求体和三个不同的用量指纹。跨会话复用留到 M1.3。
- [x] 回归 [Responses 工具调用](../test/agent/openai-responses.test.ts)，保持两次请求、一次工具执行。

复验命令为 `bun test examples/chatbot/DeepSeek.test.ts test/agent/{openai-responses,llm,context-usage,token-meter,long-task-live,capacity-probe}.test.ts` 和 `bun run check-types`。

## M1.2 收拢连接配置

目标是让无效配置在注册前失败，并保留现有客户端复用、模型选择和请求计数。继续提供 `const { model, provider } = yield* deepSeek`。

### 已验证的基线

在 `7145602` 上用虚构凭据、本地 HTTP 服务和替换后的 Fetch 做了以下实验。没有访问付费模型。

| 路径                                         | 观察结果                                                                                                                 | 对实现的影响                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| [终端入口](../examples/chatbot/Run.ts)       | 正常配置、纯空白 Key、纯空白模型名各向本地服务发送一次。空字符串 Key 退出码为 1，未发送                                  | 保留正常路径，在注册前拒绝纯空白                                  |
| [连接工厂](../examples/chatbot/DeepSeek.ts)  | 同一装配结果注册两条路由，各调用一次。每组只构造一个 OpenAiClient，发送两次                                              | 保留闭包复用。重复执行 `yield* deepSeek` 仍是不同连接             |
| SDK 拼接地址                                 | `/v1` 与 `/v1/` 均产生 `/v1/responses`。带查询参数或片段时，`/responses` 被拼到了 `?` 或 `#` 后面                        | 校验基址，路径拼接继续交给 SDK                                    |
| [原生 Web](../examples/dsh-web/RunNative.ts) | 本地安装在缺少 Key 时执行 `--help` 仍返回 0。最小 bootDsh 实验中，两种插件失败路径均在宿主得到 ChildFailed，日志保留原因 | 配置检查留在插件内，保留提前退出。不能承诺 CLI 直接捕获供应商错误 |

[四个项目的对照](MODEL-PROVIDER-RESEARCH.md#m12-的跨项目对照)说明了各自的凭据和客户端生命周期。这里的凭据在装配时固定，轮换需要重新装配。

### 接口与配置

在 [DeepSeek.ts](../examples/chatbot/DeepSeek.ts) 内保留三个职责。只导出现有装配入口，暂不增加新的 Service、插件或公开参数对象。

1. `deepSeekConfig` 从当前 Effect ConfigProvider 读取并校验默认模型、基址和 Key。用 `Config.schema` 分字段解码，默认值放在各自字段上。配置错误映射为本地 `DeepSeekConfigError`，承载字段名和固定原因，不附带原值、原始 cause 或完整配置。
2. `deepSeek` 读取一次配置，创建一个 `OpenAiClient`，返回默认模型和 `makeProvider(client)`。保留 `FetchHttpClient.layer` 和请求时的 Fetch 注入。配置无效时客户端构造数和发往模型的请求数都为零。
3. `makeProvider(client)` 返回现有 `LlmProvider`。每次请求使用调用方选定的模型和档位，沿用 M1.1 的检查。宿主决定路由名和注册作用域。配置中的模型仅作宿主默认值。

| 环境变量            | 缺失时                     | 建议校验                                                                                                     |
| ------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `DEEPSEEK_MODEL`    | `deepseek-flash`           | 用 `Schema.Trimmed.check(Schema.isNonEmpty())` 拒绝空白或首尾空格。保留自定义模型名                          |
| `DEEPSEEK_API_KEY`  | 启动失败                   | 用 `Schema.Redacted` 包裹独立的 Key 校验，只允许非空的可见 ASCII 字符，不自动修剪空白                        |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 用 `Schema.URLFromString` 校验绝对 HTTP(S) 地址，拒绝内嵌凭据、查询串和片段。允许网关路径、尾斜杠和本地 HTTP |

优先使用宿主提供的 ConfigProvider。需要部分覆盖时，由宿主用 `ConfigProvider.layerAdd(overrides, { asPrimary: true })` 明确后备来源。测试用 `ConfigProvider.layer` 完整替换，避免读取机器环境。默认环境提供器把空字符串当作缺失，空模型名或空基址据此回落默认值。纯空格会进入校验并失败。若提供器启用 `preserveEmptyStrings`，显式空串也应失败。

### 宿主边界

- [Chatbot](../examples/chatbot/Run.ts) 和 [混合终端](../examples/mixed-runtime/Chat.ts) 已共享入口。保留现有调用，更新 README 的默认值和错误示例。
- [WebRuntime](../examples/mixed-runtime/WebRuntime.ts) 在插件内移除配置和注册的两个 `Effect.orDie`，保留可处理的配置错误与 `LlmError`。通过 [loader](../packages/loader/src/Load.ts#L981-L993) 传出时，确保日志包含失败字段，启动失败且没有发布就绪服务。若要求在宿主按字段捕获原错误，需要单独设计插件错误传播。
- [Live](../examples/long-task/Live.ts) 和 [CapacityProbe](../examples/long-task/CapacityProbe.ts) 保留 `task`、`probe` 与主模型、摘要各自的传输计数。只补验证，不改变报告格式。
- [DshChat](../examples/mixed-runtime/DshChat.ts) 和官方 Web 走 DSH 的 Messages 协议，使用不同的地址规则。保持原样。

### 提交顺序

| 顺序                   | 提交范围                                                                                                     | 合入条件                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| M1.2.1 配置与工厂      | `DeepSeek.ts`、`DeepSeek.test.ts` 和 README。先复现无效配置仍能发请求，再实现分字段校验并提取 `makeProvider` | 无效配置不创建客户端，不发送请求，不泄露原值。正常配置保持 M1.1 行为和客户端复用                  |
| M1.2.2 自定义 Provider | 在 `examples/chatbot/` 提取通用终端入口。保留默认 `runChatbot(profile)`，终端接口在 M1.2.4.3 调整            | 使用空 ConfigProvider 和本地模型完成两轮终端对话。原 DeepSeek 入口仍能通过本地 HTTP 服务收发消息  |
| M1.2.3 Web 启动与回归  | 修改 `WebRuntime.ts` 的配置和注册错误处理。复验终端、Web、长任务与容量探针                                   | 保留无 Key 的帮助命令。配置错误报告字段且不会就绪，调用计数与基线一致。通过全仓检查后统一模型引用 |

### 验收清单

- [x] [配置测试](../examples/chatbot/DeepSeek.test.ts)覆盖缺失、空白、显式值优先、无效 URL 及错误和会话记录的脱敏。无效配置在构造客户端前失败。
- [x] 提取配置和工厂，验证两条路由复用一个客户端、独立装配相互隔离、显式模型优先于默认值。M1.1 回归通过。实际 CLI 使用本地服务，正常配置向 `/v1/responses` 发送一次，空白 Key 和空白模型名退出码为 1，均未发送请求。
- [x] 原生 Web 去掉两个 `orDie`，插件保留配置与注册错误，宿主启动失败仍返回 `ChildFailed`。重复注册返回 `LlmError`，原绑定仍可用。
- [x] [原生 Web 回归](../test/compat/dsh/web.ts)使用 DSH 0.2.3-alpha.4、Chrome 和本地模型替身。无 Key 时帮助命令退出码为 0，无效 Key 时启动退出码为 1，日志显示字段名且不含原值。两者均未请求模型。正常启动后验证流式对话、刷新恢复和 high、max、low 三个推理档位。
- [x] [工具集成测试](../test/agent/openai-responses.test.ts)保持两次请求、一次工具执行。[长任务失败样本](../test/agent/long-task-live.test.ts)主请求 1 次、摘要 0 次，[容量探针成功样本](../test/agent/capacity-probe.test.ts)主请求 8 次、摘要 4 次。`bun run check` 通过，771 项通过、14 项跳过、0 项失败。未使用 `--live`。

### 上层应用如何提供自定义 Provider

上层应用可以直接使用 [LlmProvider](../packages/agent-runtime/src/Llm.ts#L45-L58)。它接收模型名和可选推理档位，返回创建 Effect AI `LanguageModel` 的 Effect。兼容现有 SDK 的服务可以复用相应工厂，自定义协议可以实现 `LanguageModel.make`。连接地址、凭据、客户端和协议转换由实现方持有。请求只携带路由名和模型选择等运行时信息。

| 使用方式     | 谁负责注册                                                                                                                                          | 谁负责选择模型                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 应用嵌入     | 宿主取得 `Llm`，在应用作用域调用 `llm.registerProvider(ref.providerId, provider)`，参见 [Headless 示例](../examples/agent-headless/Task.ts#L24-L45) | 宿主调用 `agents.create({ model: ref })`                           |
| profile 插件 | 包导出 `plugin(entry)`，用 `Plugin.gen` 和 `Plugin.requires([Llm])` 获取已有服务，解码自己的配置并注册。插件卸载时释放路由                          | 宿主显式指定已注册的路由和模型。profile 的插件包名与路由名可以不同 |

同一路由只注册一次。将客户端资源绑定到注册方的作用域，先取得资源再注册。注销会阻止新的解析，在途请求的中断仍由请求方管理。供应商要拒绝不支持的选择，避免实际请求和用量指纹不一致。通用 `Llm` 无法自行检查任意 SDK 发出的 HTTP 内容。支持对话和摘要时分别验证 streamText 和 generateText，工具执行继续交给 AgentLoop。

[Run.ts](../examples/chatbot/Run.ts) 保留 `runChatbot(profile)` 作为 DeepSeek 默认入口。[Terminal.run(agent)](../examples/chatbot/Terminal.ts) 只使用已有 Agent 的 ID、模型引用和发送方法。退出终端时关闭输入接口，宿主管理 Agent 和 Provider 的作用域。[终端回归测试](../test/agent/chatbot.test.ts)验证了 `/exit`、EOF 及非交互式请求失败后宿主仍能继续同一会话。

2026-12-17 在 `fffbba0` 上用临时本地插件和空 ConfigProvider 验证了 TOML 装配、Agent.send 流式回复、Llm.generate 非流式回复、重复路由拒绝和自定义档位错误。原型通过类型检查。未使用外部模型。M1.3.1 已将这条插件路径纳入离线回归。

## M1.2.4 统一模型引用

- [x] M1.2.4.1 从 `@etsc/agent-runtime` 导出 [Provider.Id](../packages/agent-runtime/src/Provider.ts)、[Model.Id 和 Model.Ref](../packages/agent-runtime/src/Model.ts)。[测试](../test/agent/model.test.ts)覆盖两种 ID 互斥、配置解码和 JSON 往返。
- [x] M1.2.4.2 注册表使用 `Provider.Id`。Agents、AgentLoop 和 Llm 传递 `Model.Ref`。工厂接收 `Model.Id` 和可选的推理档位。同步更新仓库内直接依赖这些接口的调用点，保持每次提交可编译。
- [x] M1.2.4.3 Chatbot 和 Headless 宿主创建 Agent。原生 Agent 固定使用创建时的模型引用副本，终端调用 `Terminal.run(agent)`。[Web 宿主](../examples/mixed-runtime/WebRuntime.ts) 注册默认模型的路由，[Web Agent](../examples/mixed-runtime/WebAgent.ts) 在每轮开始时读取 DSH 选择，保留 DSH 的会话和取消机制。
- [x] M1.2.4.4 [迁移回归](../test/agent/model-compat.test.ts)在旧版 JSONL 上验证两轮前缀、缓存计量、独立摘要模型和压缩后重新打开会话。与 `717bbfa` 对照的两个窗口下，调用顺序、可见历史、计量结果和续聊指纹均一致，见 [ADR 0009](adr/0009-model-reference.md)。

已有品牌 ID 时用 `Model.Ref.make({ providerId, id })`。TypeScript 会拒绝把两种 ID 传反。手写配置可用 `Model.make({ providerId: "company", id: "internal-model" })`。从外部读取未知值时用 `Schema.decodeUnknownEffect(Model.Ref)`，让解码错误保留在 Effect 错误通道。

[模型请求](../packages/agent-runtime/src/AgentLoop.ts)在刷新时复用本轮的模型引用。系统提示模板仍读取 `provider` 和 `model` 两个字符串。压缩插件从原有配置构造独立的摘要模型引用。[用量指纹](../packages/agent-runtime/src/ProviderUsage.ts)沿用旧字段名和序列化顺序，[回归测试](../test/agent/token-meter.test.ts)固定了 `717bbfa` 上缺省档位和 `high` 两个请求的摘要值。

品牌只区分 ID 的用途。两个普通字符串传反、路由尚未注册或模型不属于指定供应商，都无法靠品牌识别。可选的 `reasoningEffort` 保留供应商原值，省略时不填默认值。

## M1.3 验证运行时边界

M1.3.1 的本地插件位于 [test/agent/fixtures/local-provider](../test/agent/fixtures/local-provider/)，仅用于测试。在 `95db558` 上运行 `bun --no-env-file test test/agent/{llm,openai-responses,model-compat}.test.ts`，5 项通过。已有用例覆盖重名注册失败后原路由仍可用、作用域关闭后新请求失败、工具调用和旧 JSONL 会话恢复。M1.3.1 新增两个用例，同一命令下 7 项全部通过。

[本地插件](../test/agent/fixtures/local-provider/Provider.ts)从 [profile.toml](../test/agent/fixtures/local-provider/profile.toml) 读取路由 `company`。宿主用 `Model.make({ providerId: "company", id: "chat", reasoningEffort: "high" })` 创建对话模型引用。压缩插件单独选择 `brief`，它拒绝任何推理档位，因此对话档位泄漏到摘要请求会使测试失败。插件实例名 `local-models` 只用于定位要卸载的实例。

- [x] M1.3.1 [插件回归](../test/agent/llm.test.ts)使用空 ConfigProvider，通过 TOML 启动应用。检查流式对话、非流式摘要提交和无效模型或档位的错误。卸载后原 Agent 仍在，`agent.send` 和 `llm.generate` 的新请求都返回 `Unknown provider: company`。
- [x] M1.3.2 [注册测试](../test/agent/llm.test.ts)验证两个 App 复用同一插件定义时各自持有同名路由，关闭其中一个不会影响另一个。重复注册失败后关闭申请方作用域，原绑定仍有效。`llm.stream(request)` 每次消费时查找路由。注销后消费返回 `Unknown provider`，重新注册后再次消费同一条 Stream 会命中新工厂。
  - [架构测试](../test/architecture/dependencies.test.ts)检查 runtime 的 dependencies、peerDependencies 和 optionalDependencies。目前唯一的外部运行时依赖是 `effect`。新增外部包需要显式更新允许列表。源码检查覆盖未声明的 SDK 类型导入和字面量动态导入，允许 `effect/ai`。
- [x] M1.3.3 [Responses 本地服务](../test/agent/openai-responses.test.ts)在工具执行后暂停第二次响应。以 AgentLoop 收到 `Do` 为同步点，分别验证正常完成、注销路由和取消请求。每组均发出 2 次 HTTP 请求、执行 1 次工具，已输出文本没有重放。
  - 关闭注册 Scope 后，新请求在本地返回 `Unknown provider: deepseek`。原请求继续收到 `ne`，最终回复为 `Done`。本例的 HTTP 客户端由宿主持有，注册 Scope 只管理路由。
  - 关闭承载本轮执行的请求 Scope 后，服务端在测试清理前收到 `request.signal` 的 `abort` 事件。会话保存部分回复 `Do`，并将本轮标为 `interrupted`。
- [x] M1.3.4 [会话恢复测试](../test/agent/model-compat.test.ts)从[同一份 JSONL](../test/agent/fixtures/model-717bbfa.jsonl)创建独立副本，通过 `agents.create` 选择原模型、只改模型名或只改路由。三组的消息、工具和推理档位相同。切换后仍能读出旧用量，但前缀指纹不匹配，计量器改用完整输入估算。新回复按本次模型选择记录用量指纹。
  - 4096 窗口下，原选择复用 900 个输入 Token，再估算新增的 12 个。切换模型名或路由后，两组都估算为 99 个。
  - 1000 窗口下，只有原选择触发摘要，压缩后估算为 58 个。两个切换组仍为 99 个，均只调用一次对话模型。旧用量来自离线样本，不能据此推断切换模型能节省 Token。
- [x] M1.3.5 [C7 离线长任务](INPUT-RESERVE.md#实际执行压缩的离线长任务)的 18 组结果全部一致。[回归测试](../test/agent/reserve-task.test.ts)覆盖全部组合，逐组检查主模型请求、摘要请求和写入会话的摘要次数。

### M1.3.5 离线验收

分别导出 M1.1 实现前的 `1f648c3` 和 M1.3.4 的 `49c8c3c`。两个目录使用各自的工作区源码和同一份第三方依赖。用 Bun 1.4.4 运行 `bun --no-env-file examples/long-task/ReserveTask.ts`，按摘要窗口、单份日志成本和输入预留倍率对齐结果。

| 指标                     | `1f648c3` | `49c8c3c` |
| ------------------------ | --------: | --------: |
| 任务成功且保留工单号     |   18 / 18 |   18 / 18 |
| 仅编辑一次配置并通过复查 |   18 / 18 |   18 / 18 |
| 主模型调用               |       378 |       378 |
| 摘要模型调用             |        91 |        91 |
| 写入会话的摘要           |        42 |        42 |

工单号每次随机生成。逐次对照各自的首份日志，确认后续主模型输入和最终回复都保留该工单号。每组主模型调用 21 次。摘要调用包括 21 次直接摘要、49 次分块和 21 次合并，只有直接摘要和合并结果写入会话。两版逐组调用数均相同。

报告模拟用量的 12 组都复用了前缀，主模型输入均在预算内。另外 6 组未报告用量，无法判定实际输入是否超限。此对照只验证离线行为和调用次数，未测量线上延迟、费用或摘要质量。

启用固定版本 DSH 时，13 项 DSH 兼容性测试全部通过，另有一项跨包文件监听测试超时。该用例单独重跑通过。保留原超时配置，按默认环境重跑 `bun run check`，791 项通过、14 项跳过、0 项失败。

M1 覆盖当前 Responses 接入路径。第二种协议、Provider 专有字段的完整持久化、同名部署热切换仍待单独验证。

## M2 的类型和模型目录

固定目录的应用可以在本地用可辨识联合类型检查组合，再构造 `Model.Ref`。动态插件仍在当前应用的注册表内解析。暂不引入全局声明合并。

M2 先区分“目录中可列出的模型”和“给定路由能否解析指定模型”，再基于同一份元数据处理对话和摘要的窗口、输出限制与推理档位。品牌类型本身不能推导模型归属，见[类型补全实验](MODEL-PROVIDER-RESEARCH.md#provider-和模型名的类型提示)。

### M2.1 调研结果

[四个项目的对照与本地实验](MODEL-CAPABILITIES-RESEARCH.md)已完成。现有 Provider 可以处理宿主列表以外的 ID。对话和摘要的预留量只参与本地计量，默认 Responses 请求没有携带输出上限。摘要长度目标在提示词和返回后校验中生效。

### M2.2.1 静态模型目录

[Model.Info 和 Model.Catalog](../packages/agent-runtime/src/Model.ts) 已用 Effect Schema 定义。[测试](../test/agent/model.test.ts)覆盖以下约定。

- 每项只要求 `id`。同一目录内 ID 唯一，重复时指出后出现的条目。ID、可选显示名和推理档位都不允许空串或首尾空白，拒绝重复档位。
- 省略 `reasoningEfforts` 表示能力未知，`[]` 表示不支持显式指定档位。各项 Token 限制可独立省略，声明时必须是正安全整数。输入和输出上限可以分别在不同请求中达到，两者之和允许超过窗口。
- 目录校验只约束静态声明。`Model.Ref`、请求选择和会话格式保持原样。

### M2.2.2 目录注册与查询

[Llm](../packages/agent-runtime/src/Llm.ts) 在每个应用的同一条注册记录里保存工厂和目录。调用 `llm.registerProvider(id, provider, { models })` 时，先校验并冻结解码得到的副本，再写入注册表。目录无效时返回带 Schema 原因的 `LlmError`，可修正后重试。重名注册失败保留原记录。

`yield* llm.listModels(id)` 读取执行时的记录，不调用工厂。两参数注册返回空目录，路由不存在或已卸载时查询失败。已拿到的目录是只读快照，重绑后重新执行查询即可看到新目录。自定义 `Llm.Service` 包装器需[转发新方法](../examples/long-task/Live.ts)。

[回归测试](../test/agent/llm.test.ts)覆盖输入修改、跨应用隔离、失败重试、卸载重绑和延迟消费流。[TOML 测试插件](../test/agent/fixtures/local-provider/Provider.ts) 只列出 `chat`，摘要仍能按 ID 调用 `brief`。准入由工厂判断，目录暂不改变请求预算。

### M2.3.1 输入预算计算

在 [inputLimits](../packages/context-compaction/src/ContextCompaction.ts) 增加可选参数 `{ unit: meter.unit, model }`。调用方分别传入对话和摘要各自的 `Model.Info`。保留原单参数调用和返回结构。本阶段只提供计算，压缩插件仍使用宿主配置。

- Token 模式下取宿主和模型窗口的较小值。保留显式安全余量，未指定时按有效窗口的 5% 向上取整。扣除宿主输出预留和安全余量后，再取剩余空间和 `maxInputTokens` 的较小值。这样不会从独立的输入上限中重复扣除预留。
- 最终可用输入决定 90% 的主动压缩阈值和向下取整的 75% 压缩目标。宿主配置或模型元数据非法、预留耗尽窗口时返回 `SessionError`。模型的 `maxOutputTokens` 不改变宿主预留。
- 缺少模型限制时沿用宿主配置。字节计量完全使用宿主的字节预算，避免混合单位。

[离线测试](../test/agent/capacity.test.ts)中，宿主窗口 16384、模型窗口 4096、输出预留 512 时，默认余量为 205，可用输入为 3379。摘要使用独立的宿主窗口 2048、模型窗口 8192 和预留 256，可用输入为 1689。

### M2.3.2 运行时预算检查

[压缩插件](../packages/context-compaction/src/ContextCompaction.ts)启动时校验宿主配置，允许宿主稍后注册 Provider。自动检查在每个逻辑步骤按 `Model.Ref` 查找模型，使用有效输入预算决定是否裁剪、压缩或拒绝请求。[工具结果裁剪](../packages/context-compaction/src/ToolResultPruning.ts)每次接收当前阈值，保留原先的会话预览和回滚规则。溢出恢复仍只允许一次重试。

手动压缩同样读取对话模型的限制。兼容仅注册摘要 Provider 的宿主，此时对话侧沿用显式预算。摘要侧单独计算容量，覆盖直接摘要、切块和合并。对话和摘要可共用同一路由下的不同模型。未列出的 ID 继续使用宿主配置，字节计量忽略 Token 上限。

[AgentLoop](../packages/agent-runtime/src/AgentLoop.ts) 通过 `step.pinCatalog` 记录检查过的目录。每次注册拥有独立的冻结副本，因此即使两份目录内容相同，[Llm](../packages/agent-runtime/src/Llm.ts) 也能在分派时按对象身份识别重绑。`expectedCatalog` 只参与本地校验，保留原有的请求指纹和 JSONL 格式。包装服务时要透传原始快照。未指定快照的直接流式调用仍在消费时解析路由。

[离线测试](../test/agent/compaction.test.ts)覆盖预算检查后重绑、溢出后重绑、直接摘要和分块期间重绑。旧步骤不会调用替换后的工厂，下一步读取新目录。提交摘要前复查注册，检测到变更时丢弃本次摘要。注册检查不会延长插件作用域，也不会主动取消已经发出的请求。

### M2.3.3 单次请求输出上限

`Model.Info.maxOutputTokens` 描述模型能力，`outputReserve` 参与本地输入预算计算，`LlmRequest.maxOutputTokens` 是本次请求的显式上限。宿主可在创建 Agent 或运行 Turn 时传入，适用于该范围内的每次对话请求。摘要另设 `summaryMaxOutputTokens`，直接摘要、分块和合并都使用该值。摘要文本继续按 `maxSummaryTokens` 和可用空间设定目标，供应商可能还会在生成上限内计入推理 Token。

[Llm](../packages/agent-runtime/src/Llm.ts) 在自然的分派路径校验正安全整数、路由的 `supportsMaxOutputTokens` 和所选模型的已知上限。按 Token 计量时，[压缩插件](../packages/context-compaction/src/ContextCompaction.ts)检查显式上限是否超过对应的预留。按字节计量时，上限仍以 Token 传给供应商。省略显式上限时继续使用供应商配置。输入用量指纹保持原格式。

[DeepSeek 适配器](../examples/chatbot/DeepSeek.ts)把显式值映射为 Responses 的 `max_output_tokens`。SDK 覆盖必须与显式值一致，[本地 HTTP 测试](../examples/chatbot/DeepSeek.test.ts)验证改写或清空时发送零请求。集成用例观测到对话请求发送 512、摘要请求发送 192，摘要文本目标仍是 64。供应商返回 `incomplete_details.reason = "max_output_tokens"` 时，摘要以 `length` 失败，重试成功后才提交。

[C7 离线回归](../test/agent/reserve-task.test.ts)覆盖原有 18 组场景。全部保留工单号、完成 17 份日志检查和一次配置修改。各组请求和提交次数与 M1.3.5 一致，合计 378 次对话调用、91 次摘要调用和 42 次摘要提交。

### M3 协议验收

#### M3.1 Responses 用量与预算

[本地 HTTP 回归](../examples/chatbot/DeepSeek.test.ts)在 JSON 和 SSE 两条路径各自对照报告用量与省略用量的行为。服务端报告 128 个输入 Token，其中缓存读取 96，适配器得到未缓存 32。40 个输出 Token 分为 16 个可见文本和 24 个推理 Token。省略 `usage` 时，非流式返回的各项用量为未知，流式完成的 assistant 记录省略用量。

流式用例关闭首轮应用后从 JSONL 恢复，用相同的模型选择和后续输入触发自动预算检查。可用输入为 224 Token，压缩阈值为 201.6。

| 首轮响应 | 后续完整输入估算 | 实际使用的预算判断                   | HTTP 请求顺序      | 摘要提交 |
| -------- | ---------------: | ------------------------------------ | ------------------ | -------: |
| 报告用量 |              226 | 复用输入 128，加新增估算 36，共 164  | 对话 → 对话        |        0 |
| 省略用量 |              226 | 完整估算触发压缩，按改写后的请求计量 | 对话 → 摘要 → 对话 |        1 |

两组都保留最终回复。缓存读取已经包含在 128 里，重开的会话要通过提示词前缀指纹校验才能复用这个值。

#### M3.2 HTTP 和 SSE 失败语义

[本地 Responses 回归](../examples/chatbot/DeepSeek.test.ts)新增 15 项测试，通过实际 HTTP 和 SSE 进入现有错误处理。HTTP 400 通过 SDK 的 `InvalidRequestError` 提供错误码。SSE 的扁平 `error`、嵌套 `error` 和 `response.failed` 都由 SDK 提供结构化错误，`context_length_exceeded` 归一化为 `LlmError.reason = "context-overflow"`。

| 场景                                   | 本轮 HTTP 调用                 | 摘要提交 | 结果                                   |
| -------------------------------------- | ------------------------------ | -------: | -------------------------------------- |
| 输出前的 HTTP 或 SSE 溢出              | 对话失败 → 摘要 → 对话重试     |        1 | 完成，只记录一次本轮用户输入           |
| SSE 溢出，重试后再次溢出               | 对话失败 → 摘要 → 对话重试失败 |        1 | 返回溢出，本轮结束                     |
| SSE 溢出发生在文本输出或工具结果提交后 | 一次对话                       |        0 | 保留部分文本或工具记录，工具只执行一次 |
| HTTP 400 `invalid_model`、429 或 500   | 一次对话                       |        0 | 保留 SDK 原因，本轮失败                |

HTTP 非溢出样本使用相同的错误文案，验证分类按结构化错误码。沿用 M2.3.3 的输出截断用例及 [Responses 取消和路由注销测试](../test/agent/openai-responses.test.ts)。

#### M3.3 协议验收回归

从仓库根目录运行本地验收，覆盖 Responses 出站请求、运行时行为和 C7。该命令通过 129 项测试。

```sh
bun --no-env-file test ./examples/chatbot/DeepSeek.test.ts \
  ./test/agent/{openai-responses,llm,model-compat,token-meter,compaction,reserve-task,session-persistence}.test.ts \
  ./test/architecture/dependencies.test.ts
```

| 验收场景         | 检查项                                                                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 出站请求         | 流式和非流式请求使用选定的模型、推理档位和显式输出上限。SDK 改写显式值时发送零请求。[本地 HTTP 用例](../examples/chatbot/DeepSeek.test.ts)                   |
| 流式工具调用     | 在 `response.completed` 前收到完整工具参数即可开始执行。下一次请求带上调用和结果，工具执行一次。[SSE 工具用例](../test/agent/openai-responses.test.ts)       |
| 非流式摘要       | 独立使用摘要模型与输出上限，完成后提交；输出截断时保留原记录。[摘要用例](../examples/chatbot/DeepSeek.test.ts)                                               |
| 用量与恢复       | 校验缓存读取与推理 Token 分项、缺省用量、JSONL 恢复后的前缀复用和压缩选择。[用量用例](#m31-responses-用量与预算)                                             |
| HTTP 和 SSE 失败 | 检查结构化错误与原始原因。输出前的溢出最多恢复一次，已输出文本或执行工具的步骤不会重放，普通 400、429、500 不触发压缩。[失败用例](#m32-http-和-sse-失败语义) |
| 取消与路由注销   | 取消会中止实际 HTTP 请求，保存已输出片段并标记中断。注销后新请求失败，已发出的响应可继续。[取消与注销用例](../test/agent/openai-responses.test.ts)           |
| 包依赖           | Runtime 的依赖约束覆盖生产源码，协议 SDK 留在适配器一侧。[架构测试](../test/architecture/dependencies.test.ts)                                               |

另用 `bun --no-env-file examples/long-task/ReserveTask.ts` 查看 C7 每组报告。[C7 回归测试](../test/agent/reserve-task.test.ts)也逐组断言工具启动、成功、失败和编辑次数。

用 Bun 1.4.4 分别重跑 M1 基线 `49c8c3c` 和 M3.2 后的 `7758000`。两版使用各自的工作区源码与相同的第三方依赖。在基线临时副本中添加相同的报告字段，从既有会话记录和任务评分读取工具与编辑次数。按摘要窗口、日志成本和预留倍率对齐后，18 组的报告逐项一致。

下表每格为**摘要调用 / 摘要提交**，两版相同。每组都使用 21 次主模型请求、启动 21 次工具，其中 20 次成功，1 次为预期的首次配置检查失败。每组只编辑一次并通过复查，最终回复保留工单号。

| 摘要窗口 | 单份日志成本 | 1.0 倍 | 1.25 倍 | 1.5 倍 |
| -------: | -----------: | -----: | ------: | -----: |
|    32768 |       未报告 |  1 / 1 |   3 / 3 |  3 / 3 |
|    32768 |         1206 |  2 / 2 |   2 / 2 |  2 / 2 |
|    32768 |         1500 |  2 / 2 |   2 / 2 |  4 / 4 |
|     4096 |       未报告 |  3 / 1 |   9 / 3 | 11 / 3 |
|     4096 |         1206 |  6 / 2 |   6 / 2 |  8 / 2 |
|     4096 |         1500 |  7 / 2 |   8 / 2 | 12 / 4 |

合计 378 次主模型请求、91 次摘要请求、42 次摘要提交和 378 次工具启动。12 组报告模拟用量的任务都复用了前缀，主模型输入均在预算内。其余 6 组以本地估算运行。协议验收使用本地 HTTP 和 SSE，C7 使用生成项目及确定性的离线模型。
