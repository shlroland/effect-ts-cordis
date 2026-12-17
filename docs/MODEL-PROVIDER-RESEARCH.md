# M1 模型接入调研

2026-12-16，仓库基线 `8e5721e`。本文记录[模型接入第一步](AGENT-FEATURE-PLAN.md#下一阶段建议模型接入)的源码证据、离线验证与建议，尚未新增公开 API。

## 后续验证

[Effect AI 扩展实验](EFFECT-AI-EXTENSIONS.md)确认可直接复用已有 Responses 适配器。下文独立包为初步提议，是否发包待宿主装配需求确认。M1 优先复用 SDK 并统一模型选择与计量，具体取舍见实验结论。

## 初步结论

保留 `@etsc/agent-runtime` 的 `Llm` 和 `LlmProvider`。建议把 [DeepSeek 示例](../examples/chatbot/DeepSeek.ts)提取为上层包 `@etsc/provider-deepseek`，用一个 Effect 工厂创建客户端，提供程序化调用和原生插件两种装配入口。宿主决定模型，插件在自己的 Scope 内向已有的 `Llm` 注册路由。第一版只做 DeepSeek Responses 和环境配置，先验证一个适配器能否同时服务 Chatbot、混合运行时和长任务。

## 本仓库已经具备的能力

| 位置                                                                                                                                                     | 观察                                                                                                                      | 对 M1 的影响                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| [Llm.ts](../packages/agent-runtime/src/Llm.ts#L45-L122)                                                                                                  | 每个 `llmPlugin()` 实例拥有自己的注册表。按 Provider 名找到工厂，再传入模型名和可选推理档位。生成与流式请求共用解析逻辑。 | 沿用这张表。注册名、模型名和传输协议各自独立。                                                |
| [Agents](../packages/agent-runtime/src/Agents.ts#L37-L76) 和 [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts#L81-L117)                            | 宿主创建 Agent 时给出选择，Loop 组装请求。注册一个 Provider 不会为 Agent 选中模型。                                       | 默认模型由宿主在创建时解析。摘要模型仍可单独选择。                                            |
| [Chatbot](../examples/chatbot/Run.ts#L9-L24) 和 [混合运行时](../examples/mixed-runtime/WebRuntime.ts#L43-L83)                                            | 前者由宿主注册，后者在插件内注册并用 `orDie` 处理失败。两者都依赖示例目录的工厂。                                         | 共享同一个工厂。迁移时消除同一实例的重复注册，把配置错误保留在可处理的错误通道。              |
| [Live](../examples/long-task/Live.ts#L57-L68)、[Task](../examples/long-task/Task.ts) 和 [CapacityProbe](../examples/long-task/CapacityProbe.ts#L87-L105) | 长任务使用 `task`，容量实验使用 `probe`，两者都要插入 HTTP 计数与超时。                                                   | 路由名可以是别名。保留直接拿到工厂结果和注入 HTTP 替身的能力。                                |
| [用量指纹](../packages/agent-runtime/src/ProviderUsage.ts#L26-L44)                                                                                       | 校验 Provider 名、模型、推理档位、工具和消息前缀，没有记录实际网关。                                                      | 同名路由改指另一种计量方式时，历史用量可能仍被复用。M1 使用不同别名区分部署，暂缓同名热切换。 |

`@effect/ai-openai` 目前由 [Chatbot 包](../examples/chatbot/package.json)声明。迁移时由适配器包直接声明。现有[架构测试](../test/architecture/dependencies.test.ts#L25-L54)检查工作区依赖方向，不能单靠这条白名单发现 runtime 直接新增第三方 SDK。建议补充对 runtime 清单和源码中具体 SDK 导入的断言。

## 四个项目的做法

下表按固定提交描述。本文把一次请求使用的注册名叫作路由，把构造模型客户端的代码叫作适配器。DSH 的 Cordis 插件生命周期在本仓库对应 Instance。

| 维度           | Pi                                                                | OpenCode                                                              | DSH                                                        | Codex                                                                  |
| -------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------- |
| 注册与选择     | ModelRuntime 组合内置定义、配置和扩展，ModelRegistry 提供调用入口 | Provider 服务保存定义，Model 服务处理模型目录，ModelResolver 准备执行 | Llm 按路由注册适配器，同一适配器可以服务多个路由           | 加载配置时合并内置与自定义定义，再按策略及配置选择 Provider ID         |
| 凭据           | RuntimeCredentials 在持久存储之上提供内存覆盖                     | Credential 管理凭据，Integration 管理连接，准备请求时解析当前连接     | DeepSeek API Key 插件把部署地址和凭据引用交给 deepseekAuth | ModelProviderInfo 描述来源，ModelProvider 和请求装配逻辑解析认证与传输 |
| 冲突和生命周期 | 注册前校验，移除扩展后重建对应定义和快照                          | 用 Effect Scope 管理订阅，连接变更后重新计算可用项                    | 批量注册先校验再提交，冲突整批失败，卸载释放所持路由       | 内置项有各自的覆盖规则，未知路由在配置选择阶段处理                     |
| M1 借鉴        | 工厂可独立使用，配置和模型选择分离                                | Effect 服务边界与作用域                                               | 插件持有注册，拒绝静默覆盖                                 | 先校验配置，区分提供商描述与执行对象                                   |

### 关键路径与源码依据

- **Pi，`8a6ac30d`**。[SDK](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/sdk.ts#L190-L202)接受已有运行时或按配置创建。[ModelRuntime](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-runtime.ts#L215-L249)装配凭据与模型，按来源[组合定义](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-runtime.ts#L305-L336)，扩展[注册与移除](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-runtime.ts#L997-L1027)会重建快照。[RuntimeCredentials](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/runtime-credentials.ts#L1-L39)允许内存覆盖。[测试](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/test/model-registry.test.ts#L1362-L1430)覆盖注册失败后旧模型仍保留。
- **OpenCode，`216c0dd3`**。[配置插件](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/config/plugin/provider.ts#L17-L77)分别更新集成与提供商。[Provider.snapshot](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/provider.ts#L313-L339)根据激活策略及连接判断可用性，订阅[连接和凭据切换事件](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/provider.ts#L369-L394)。[ModelResolver](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/model-resolver.ts#L588-L656)准备执行时才解析当前连接。[配置测试](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/test/config/provider.test.ts#L38-L100)覆盖模型覆盖项和不支持的路由。目录可见与请求成功是两个不同的判断。
- **DSH，`5cbf6b8d`**。[API Key 插件](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek-api-key/src/index.ts#L35-L97)连接凭据来源并分别注册可配置项和 DeepSeek 路由。[适配器宿主](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek/src/host.ts#L52-L89)复用 [Llm.registerAdapter](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/src/index.ts#L376-L432) 的注册句柄。[路由替换测试](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/tests/service.spec.ts#L381-L404)与[卸载测试](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/tests/service.spec.ts#L663-L678)区分已准备的请求和后续查找。这里参考插件边界，保留本仓库已有的 Responses 协议。
- **Codex，`c618b100`**。[配置加载](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/config/mod.rs#L4363-L4398)合并并选择路由，[内置项覆盖规则](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/model-provider-info/src/lib.rs#L821-L867)按 Provider 区分。[环境变量引用](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/model-provider-info/src/lib.rs#L537-L557)和[配置测试](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/model-provider-info/src/model_provider_info_tests.rs#L125-L186)展示配置与实际取值的区别。[客户端](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/client.rs#L1538-L1568)通过统一入口解析当前请求所用的路由和认证。

以上四个提交与 [C1 调研](CONTEXT-MANAGEMENT-RESEARCH.md)一致。阅读了源码和测试，未运行上游测试。混合运行时当前[依赖的 DSH](../examples/mixed-runtime/package.json)是 `0.2.3-alpha.4`，上游比较只用作设计参考。

## M1.2 的跨项目对照

2026-12-17 复核。沿用 M1 的四个固定提交，比较下面列出的调用路径。SDK 对象的构造次数不能说明底层 HTTP 连接是否复用。上游只阅读源码与测试，未运行四个项目。

| 维度       | Pi                                              | OpenCode                                                  | DSH                                                              | Codex                                                        |
| ---------- | ----------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------ |
| 代表路径   | OpenAI Responses                                | AI SDK 分支                                               | DeepSeek API Key，Messages                                       | Responses                                                    |
| 配置和凭据 | 运行时 Key 覆盖凭据存储，调用参数还可显式给 Key | 每次解析指定身份或当前连接，指定身份失败时直接报告        | 配置持有凭据引用。基址按显式配置、启动环境、默认值选择           | 先合并 Provider 定义，按策略和配置选择。请求时解析认证       |
| 生命周期   | 每次调用创建 OpenAI 客户端                      | 服务内分别缓存 SDK 和语言模型，身份令牌可以更新           | 注册适配器，请求时授权并调用 fetch                               | 会话共享 ModelClient，每轮显式传模型与推理参数               |
| 失败时机   | 请求准备时区分未知 Provider 和认证未配置        | 模型准备时区分授权与初始化错误，允许显式启用免 Key 的服务 | 无凭据时隐藏模型，发起请求时报告缺失。错误中只指出凭据引用和原因 | 配置阶段拦截互斥认证项，读取指定环境变量时拒绝缺失或纯空白值 |

### 源码路径

- Pi `8a6ac30d`。[内存覆盖](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/runtime-credentials.ts#L14-L30)、[请求装配](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/coding-agent/src/core/model-runtime.ts#L705-L739)、[每次调用构造客户端](https://github.com/earendil-works/pi/blob/8a6ac30d9abd98c367f28e5058c71f4853073834/packages/ai/src/api/openai-responses.ts#L181-L198)。这里的优先级只描述凭据覆盖，其他选项各有合并规则。
- OpenCode `216c0dd3`。[ModelResolver](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/model-resolver.ts#L593-L647) 读取当前身份和连接，[AISDK](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/aisdk.ts#L209-L267) 将可更新的身份令牌与缓存键分开。其[原生 Provider 分支](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/model-resolver.ts#L244-L264) 有独立构造路径。
- DSH `5cbf6b8d`。[基址解析](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek/src/config.ts#L335-L341)、[密钥规范化](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/credentials/credentials/src/api-key.ts#L23-L38)、[请求授权与撤销](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek/src/adapter.ts#L97-L155)、[模型发现测试](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm-deepseek-api-key/tests/discovery.spec.ts#L8-L52)。这里比较上游的设计，不推断当前示例依赖版本的行为。
- Codex `c618b100`。[路由选择](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/config/mod.rs#L4363-L4398)、[互斥项校验](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/model-provider-info/src/lib.rs#L365-L451)、[环境变量取值](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/model-provider-info/src/lib.rs#L537-L557)、[会话共享状态](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/client.rs#L362-L380)、[请求装配](https://github.com/openai/codex/blob/c618b1008b55b01f44ffd6f6e836641906725ac6/codex-rs/core/src/client.rs#L1538-L1568)。这里的 `env_key` 仅讨论配置了该字段的 Provider。

### 对本仓库的影响

- 沿用现有客户端闭包和按请求选择模型的方式。凭据在装配时固定，轮换需要重新装配。以后支持多账户或凭据热更新时再评估按请求授权和缓存失效。
- 采用 DSH 的 HTTP(S) 基址校验思路，保留 Responses 协议。DSH 会修剪 Key 首尾空白，再检查可见 ASCII。我们的初稿把模型名的 Schema 也用于 Key，离线验证发现 `Schema.Trimmed.check(Schema.isNonEmpty())` 允许内部空格和换行。建议给 Key 单独的校验，继续拒绝首尾空白，补充内部空白和控制字符用例。是否进一步限定为可见 ASCII 取决于兼容网关要求。
- 当前只有一条选定的 DeepSeek 连接，配置不合法就在装配时失败。多 Provider 目录中的可用性判断、动态凭据、额外注册表与 SDK 缓存留待出现相应需求时再评估。

### Provider 和模型名的类型提示

2026-12-17 用 TypeScript 6.0.3 语言服务检查了已安装的 `@deepseek-ai/dsh-agent@0.2.3-alpha.4` 和 OpenCode `216c0dd3` 的 Promise 客户端。两者在空字符串处都没有返回具体名称候选，也没有拒绝虚构的 `company/demo-chat` 组合。这里只验证 TypeScript 类型，不涉及编辑器插件的额外提示。

- **DSH**。上游 [AgentOptions](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/core/agent/src/runtime-types.ts#L32-L39) 的 provider、model 都是可选字符串。[目录查询与精确解析](https://github.com/deepseek-ai/deepseek-harness/blob/5cbf6b8d614020bb10f4c1343b0f26c61a40767f/packages/llm/llm/src/index.ts#L733-L771) 分开处理。按目录选择的入口可以限制可选项，直接请求则由适配器解释该模型 ID，未列出不等于不可用。
- **OpenCode**。[SessionCreateInput](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/client/src/promise/generated/types.ts#L4018-L4032) 的 model.providerID 和 model.id 都是字符串。内部用 [Provider.ID](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/schema/src/provider.ts#L9-L27) 和 [Model.ID](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/schema/src/model.ts#L11-L45) 区分标识类型。内置 Provider 常量有属性补全。品牌类型防止两类 ID 互换，无法表达某个模型属于哪家供应商。[会话执行器](https://github.com/anomalyco/opencode/blob/216c0dd36820fe4b43cb978fe9ae2ad36192d111/packages/core/src/session/runner/model.ts#L96-L112) 在运行时按两个 ID 查找显式选择的模型。
- **本仓库建议**。保留动态注册和字符串入口。上层若已有静态模型目录，可用按路由区分的联合类型检查选择，再传给 `agents.create`。用两条虚构路由复验，空 provider 有两项候选，选中 company 后 model 只提示该路由的两个模型，跨路由组合报 TS2322。暂不引入全局声明合并。后续模型目录需要区分可发现的模型与允许直接请求的模型。

在 `7389446` 上用 TypeScript 6.0.3 的 Compiler API 读取根 tsconfig，原始程序的语义错误为 0。仅在内存里将 `LlmRequest.provider` 和 `LlmRequest.model` 分别改为 `Schema.brand` 派生的 ProviderId 与 ModelId，再执行相同检查，29 个文件出现 212 条错误。原因之一是 [RunTurnOptions](../packages/agent-runtime/src/AgentLoop.ts#L31) 继承这两个字段，进而影响 [CreateAgentOptions](../packages/agent-runtime/src/Agents.ts#L12) 和各宿主调用。这个实验衡量直接收紧公开输入的影响，未测试只给内部解析结果加品牌的方案。

## 本地验证

执行 `bun test test/architecture/dependencies.test.ts test/agent/{llm,openai-responses,long-task-live,capacity-probe}.test.ts`，13 个测试通过。另用临时脚本运行以下探针。配置来自 `ConfigProvider.fromUnknown`，模型使用本地替身，未发送付费请求。

| 操作                                                                             | 观察                                                                                 |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 在同一个 Llm 上先注册 A，再用同名注册 B                                          | B 返回 `Provider already registered`，后续调用仍命中 A                               |
| 同名路由放入第二个 App，使用 `Plugin.gen` 注册                                   | 两个实例分别解析各自的工厂                                                           |
| 关闭 A 的注册 Scope，再消费此前构造的 Stream                                     | 返回 `Unknown provider`。同名路由可以重新注册                                        |
| 本地模型进入 `generateText` 后用 Deferred 暂停，关闭独立的注册 Scope，再解除暂停 | 新请求找不到路由，已进入模型的调用正常完成。这里只验证注销行为，未关闭请求所属 Scope |
| 向现有示例分别提供缺失、空字符串和全空格的 Key                                   | 缺失和空字符串返回 ConfigError，全空格能通过初始化                                   |
| 提供格式错误的地址、空模型名、不支持的推理档位                                   | 地址能通过初始化，空模型名回退到默认值，不支持的档位在解析模型时返回 LlmError        |

后续进展见 [M1.3 实施计划](MODEL-PROVIDER-PLAN.md)。前三项探针已纳入[注册回归测试](../test/agent/llm.test.ts)。延迟消费的流还没有发出请求，无法据此判断注销对在途请求的影响。M1.3.3 通过 [Responses 本地服务](../test/agent/openai-responses.test.ts)补充了在途验证。在宿主持有客户端的情况下，注销路由后已经开始的响应仍能完成，关闭请求作用域则会中断响应。

## 实施建议

以下是调研阶段的初稿。后续的 [M1 实施计划](MODEL-PROVIDER-PLAN.md) 调整了步骤顺序，先在示例工厂验证请求一致性，暂缓独立发包和插件迁移。

### M1.1 提取工厂和配置

- **采用**上层适配器包。依赖方向为 `@etsc/provider-deepseek → @etsc/agent-runtime`，适配器另依赖 `@etsc/core`、Effect 和客户端 SDK。无需让 runtime、Headless 或上下文压缩包导入具体 Provider。
- **调整**现有示例工厂。将读取配置、创建客户端和选择默认模型分开。宿主可直接拿到 `LlmProvider`，每次装配创建一次客户端，按请求提供的模型和推理选项构造 LanguageModel。保留 `off → none` 映射、`store: false` 和现有 HTTP 注入位置。
- **配置来源**。程序化显式值优先，其次为宿主 Effect Config，最后使用现有默认值。保留 `DEEPSEEK_MODEL`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_API_KEY`。默认模型为 `deepseek-flash`，URL 为 `https://api.deepseek.com`，Key 无默认值。显式传入的空白标识、纯空白 Key 和非法地址在注册前失败，保留本地 HTTP 测试地址。
- **凭据边界**。Key 通过 `Config.Redacted` 或宿主传入的 Redacted 读取。首版 TOML 只允许公开的注册名，凭据与部署地址由宿主一起提供。用 Effect Schema 拒绝未知字段，配置错误只暴露字段和原因。测试用虚构值检查日志、公开错误和 Session 记录。不要把整个配置对象写入请求或用量指纹。

### M1.2 原生插件和迁移

- **采用** [工作区工具的注册方式](../packages/workspace-tools/src/WorkspaceTools.ts#L17-L29)。用 `Plugin.gen` 配合 `Plugin.requires(Llm)` 注册，默认名 `deepseek`。不在插件内部重建 `llmPlugin()`。依赖由同一作用域的 runtime 提供。
- Chatbot 通过 profile 装配插件，宿主用共享的默认模型解析函数创建 Agent，去掉手动注册。混合运行时先保留工厂入口及原有初始化顺序。长任务和容量实验保留各自的路由名与请求计数。每个入口只选一种注册方式。
- 注册 Scope 结束时释放路由。单次请求的中断由调用方 Scope 管理，避免为卸载引入隐式重试或请求重放。配置失败发生在注册前，重复注册保留原绑定，未知路由和请求失败沿用 `LlmError`。保留上下文溢出和输出超限的错误分类。

### M1.3 验收条件

1. 固化上述探针，验证两个 App 隔离、注册回滚、Scope 关闭、同名重新注册和已开始请求的行为。补充流式消费中断与插件卸载的交叉测试。
2. 启动实际 TOML profile，用本地 HTTP 替身验证 `generate` 和 `stream`、显式模型选择、推理选项及错误消息。保留 C6 的 HTTP 上限测试，确认替换工厂后仍能计数。
3. 更新 workspace 清单、类型检查范围、架构测试和打包检查。在最小宿主单独安装适配器并加载，验证无适配器时通用 runtime 仍能使用自定义 Provider。

**暂缓**持久化密钥库、OAuth、多账户切换、远程模型目录与自动发现。**不采用**第二张全局注册表、同名静默覆盖或新增对具体 SDK 的底层依赖。对复用现有路由和 Scope 的判断置信度高。单一适配器尚不足以确定跨供应商配置的公共字段，待第二种协议接入前再评估。模型窗口、输出限制和能力声明留给 M2。
