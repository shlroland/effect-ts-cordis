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

[现有注册测试](../test/agent/llm.test.ts#L8-L51)覆盖作用域释放，[Responses 本地服务测试](../test/agent/openai-responses.test.ts#L65-L113)覆盖完整工具调用链。临时探针还没有成为仓库的回归测试。实际客户端在插件卸载时能否继续完成流式请求，需要在 M1.2 用可暂停的本地 HTTP 服务验证。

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
