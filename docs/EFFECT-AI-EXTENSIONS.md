# Effect AI 扩展能力与 M1 选型

2026-12-16，仓库基线 `d368214`。对照本地安装的 `effect` 和 `@effect/ai-openai` 4.1.4，使用本地模型和内存 HTTP 替身验证。下列接口在该版本多标为 unstable，升级时需重新核对。

**建议 M1 继续直接使用 Effect AI。** DeepSeek 示例走 OpenAI Responses 兼容路径，可复用 SDK 的请求编码、流式解码、用量与错误模型。应用只需提供连接配置、模型选择和少量参数映射。把示例提取为可复用模块有实际价值，是否独立发包取决于宿主能否单独安装它。首版无需自建协议框架。

## 从最小的扩展点开始

| 需求                           | 4.1.4 提供的接口                                                                                                                                                                                                                                                                                   | 使用边界                                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 同一协议切换端点、配置访问凭据 | [OpenAiClient.make / layer / layerConfig](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiClient.ts#L390-L465)                                                                                                                                                | 客户端按连接装配。别名、默认模型和可信配置来源由宿主决定。                                                                         |
| 调整 HTTP 请求                 | [transformClient](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiClient.ts#L206-L245)、[OpenAiConfig.withClientTransform](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiConfig.ts#L87)                                | 适合附加请求头、观测等。协议事件发生变化时仍需对应的解码逻辑。                                                                     |
| 调整单次请求                   | [OpenAiLanguageModel.withConfigOverride](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiLanguageModel.ts#L804-L881)                                                                                                                                          | 按 Effect 上下文覆盖配置，顶层浅合并。流式调用要覆盖消费 Stream 的 Effect。                                                        |
| 固定模型或切换依赖             | [Model.make 和 captureRequirements](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/ai/Model.ts#L36-L158)、[OpenAiLanguageModel.model / layer / make](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiLanguageModel.ts#L628-L681) | `make` 返回模型服务的 Effect，`layer` 提供服务，`model` 还会提供名称。捕获依赖得到可再次使用的 Layer，不能据此假定有全局模型缓存。 |
| 自定义新协议                   | [LanguageModel.make](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/ai/LanguageModel.ts#L857-L934)                                                                                                                                                                    | 实现 `generateText` 和 `streamText`，将协议转为 SDK 的编码事件。可选适配结构化输出 Schema 和历史里的 system 消息能力。             |
| 供应商专有字段                 | [Prompt 与 Response 模块扩展](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/ai/openai/src/OpenAiLanguageModel.ts#L155-L333)、[Prompt.fromResponseParts](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/ai/Prompt.ts#L2244-L2287)                   | 类型声明、实际编解码、持久化回放是三个步骤。声明字段不会自动新增协议支持。                                                         |
| 按键复用资源                   | [LayerMap](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/LayerMap.ts#L80-L114)                                                                                                                                                                                       | 按键懒构建、可配置空闲回收、支持主动失效。注册冲突和插件卸载由宿主管理。                                                           |
| 顺序回退                       | [ExecutionPlan](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/ExecutionPlan.ts)、[Stream.withExecutionPlan](https://github.com/Effect-TS/effect/blob/effect%404.1.4/packages/effect/src/Stream.ts#L10542-L10555)                                                     | 需要明确已输出部分内容、已接纳工具调用的处理规则。                                                                                 |

后两项来自通用 Effect。它们可以和 AI Layer 组合。

## 离线实验

用临时 TypeScript 脚本运行并通过独立类型检查。HTTP 替身拦截全部请求并回显收到的模型名，未访问模型服务。以下结果验证本地 SDK 行为，不能说明任一远端网关支持所有参数。

1. **共享连接**。同一客户端提供给两个 Model。原生 `OpenAiLanguageModel.model("m-a")` 的 ProviderName 为 `openai`。用 `Model.make("task", "m-a", ...)` 和 `Model.make("summary", "m-b", ...)` 可使用各自的业务名。四个并发请求的输出上限分别为 100、222、333、100，只有第二个请求携带 low 推理档位。HTTP 转换函数添加的测试头和替身返回的缓存读取量均可验证。
2. **模型身份**。给 `task/m-a` 应用 `withConfigOverride({ model: "m-c" })` 后，`ModelName` 仍为 `m-a`，HTTP 请求已经发往 `m-c`。再通过仓库的 `Llm.generate` 调用两次，切换覆盖值前后的 [requestPrefix](../packages/agent-runtime/src/ProviderUsage.ts#L26-L44) 摘要相同。这说明隐式覆盖可以绕过用量前缀校验。现有示例未观察到实际误用。
3. **自定义模型**。用 `LanguageModel.make` 生成本地模型，注册给现有 [Llm](../packages/agent-runtime/src/Llm.ts#L54-L122)。非流式文本和四个流式事件都能返回。给文本附加 `metadata.fixture.tag`，经 `Prompt.fromResponseParts` 转成下一次输入后能在 `options.fixture.tag` 取回。该实验只走 SDK 转换。[AgentPrompt](../packages/agent-runtime/src/AgentPrompt.ts#L36-L66) 目前按文本和工具重建历史，无法自动获得这项保留能力。
4. **按键复用**。显式设置一分钟空闲保留期。依次获取 task、task、summary，构建两次。使 task 失效后再次获取，构建次数增至三次。当前示例已经复用客户端，尚无引入缓存的必要。
5. **流式回退**。第一条流输出 partial 后失败，第二条流输出 fallback。默认策略将两段输出拼在一起并报告成功。开启 `preventFallbackOnPartialStream` 后仅留下 partial 并返回失败。这个开关只能看到 Stream 已发出的元素，无法判断 AgentLoop 已经产生的副作用。

## 模型装配示意

以下代码演示已提供 `OpenAiClient` 时如何给兼容端点设置路由名。调用时还需让宿主提供客户端。普通固定模型可以省去业务别名，直接用 `OpenAiLanguageModel.model`。

```ts
import { OpenAiLanguageModel } from "@effect/ai-openai"
import { Effect } from "effect"
import { LanguageModel, Model } from "effect/ai"

const name = "deepseek-flash"
const model = Model.make(
  "deepseek",
  name,
  OpenAiLanguageModel.layer({
    model: name,
    config: { store: false, reasoningModel: false, reasoning: { effort: "none" } }
  })
)

const request = LanguageModel.generateText({ prompt: "Hello" }).pipe(Effect.provide(model))
```

`Model.ProviderName` 是 Effect 上下文里的值。上面的代码不会向 `Llm` 注册 `deepseek`。现有 `LlmProvider` 返回服务实例，取出实例后不能假设 Layer 中另外两个名称服务仍在调用方上下文里。

## 对原 M1 方案的修订

- 保留 `Llm.registerProvider` 的路由、重名检查和作用域释放。它与 SDK 的模型服务各有职责。先沿用 `OpenAiLanguageModel.make` 返回的服务，固定模型宿主可直接用 Layer。只有当宿主需要按名称挂载和卸载时才用注册入口。
- 由宿主先解析路由、模型、推理档位，再生成请求和用量指纹。阻止底层作用域在计量后隐式换模型，或者把最终生效配置提前纳入统一解析。M1 验收补充“同一声明、不同实际模型”回归用例。
- 在第二种协议接入前，先做好配置校验、共享客户端、HTTP 替身与示例迁移。兼容性测试先覆盖工具、流式事件、Usage 和错误。确认已有适配器无法表达的协议差异后，再用 `LanguageModel.make` 扩展。
- 继续由 AgentLoop 控制工具准入与重试。优先补测供应商字段在 Session 写入、恢复和压缩后的保留边界。暂缓全局模型缓存和透明跨模型回退。
