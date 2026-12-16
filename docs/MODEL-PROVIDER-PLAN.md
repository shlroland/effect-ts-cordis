# M1 让模型选择、用量计量和实际请求一致

目标是让宿主选定的模型和推理档位贯穿预算检查、前缀校验和 HTTP 请求。Chatbot、混合运行时和长任务继续使用 Effect AI 的 Responses 客户端。

按下表依次提交，开发基线为 `5cc4965`。编号用于规划，尚未开 PR。

| 步骤                | 依赖         | 改动范围                                                                                                                                                            | 合并前评审                     |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| M1.1 明确请求选择   | 当前开发基线 | `examples/chatbot/{DeepSeek,DeepSeek.test}.ts`、`test/agent/openai-responses.test.ts`                                                                               | 确认隐式换模型的调用将收到错误 |
| M1.2 收拢连接配置   | M1.1         | `examples/chatbot/{DeepSeek,Run}.ts`、`examples/chatbot/README.md`、`examples/mixed-runtime/WebRuntime.ts`、`examples/long-task/{Live,CapacityProbe}.ts` 和相关测试 | 确认非法配置的启动错误和默认值 |
| M1.3 验证注册与恢复 | M1.2         | `test/agent/{llm,openai-responses,context-usage,long-task-live,capacity-probe}.test.ts`、`test/architecture/dependencies.test.ts`                                   | 沿用现有接口与交互             |

## 选择由谁负责

- 宿主装配时解析连接地址、凭据和默认模型。连接使用一个 `OpenAiClient`，凭据仅在客户端构造时使用。
- [LlmRequest](../packages/agent-runtime/src/Llm.ts#L45-L58) 中的 `provider`、`model`、`reasoningEffort` 决定本次请求。路由名可以是 `deepseek`、`task` 或 `probe`。不同部署使用不同路由名。暂不支持同名路由在恢复会话时切换到另一种计量方式。
- [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts#L212-L219) 在消费流之前计算[用量指纹](../packages/agent-runtime/src/ProviderUsage.ts#L26-L44)。[Llm](../packages/agent-runtime/src/Llm.ts#L88-L122) 随后按路由名解析工厂。工厂只能把已选参数转换为 SDK 表示。DeepSeek 将缺省和 `off` 映射为 `none`。指纹继续保留请求原值，语义等价的不同写法可能少复用一次前缀。
- 配置和请求都沿用现有入口。固定模型可由 `Model.make` 提供 Layer，但 [Effect AI 实验](EFFECT-AI-EXTENSIONS.md) 已验证，仅切换到 Model 仍允许实际请求与 ModelName 不一致。动态宿主保留 `Llm.registerProvider` 的重名检查和 Scope 释放。暂不增加注册表、模型缓存、透明降级或公开适配器包。

## M1.1 在发送前检查模型冲突

### 校验放在哪里

[DeepSeek 工厂](../examples/chatbot/DeepSeek.ts)每次解析模型时校验一次。沿用 `LlmRequest` 和 `LlmProvider`，不改 AgentLoop、用量指纹和 Session 格式。调用方要换模型或档位时，直接改请求，这样预算和用量校验也能看到新选择。

`@effect/ai-openai@4.1.4` 的 `OpenAiLanguageModel.make` 在 generateText 和 streamText 执行时才读取 Config。它先放入模型名和工厂配置，最后浅合并当前上下文的 Config。单独传 `reasoning.summary` 会替换整个 `reasoning`。上一次原型只比较有值的覆盖项，会漏掉显式传入的 `undefined`。

1. 保留现有 Schema。请求缺省或为 `off` 时使用 `none`，接受 `none | low | high | max`。非法档位沿用现有错误路径。
2. 在解码成功后、调用 `OpenAiLanguageModel.make` 前读取当前调用的 Config。注册时只捕获客户端。流式调用在消费流时执行检查。
3. 按 SDK 的顺序计算模型和档位。先检查模型，再检查档位。冲突只报告字段名，不附加配置、凭据或 `reason`。这样上下文管理不会把它当作窗口溢出或输出超限。
4. 通过后将原始工厂配置交给 SDK。其余参数仍由 SDK 处理。不要回写 Config、修改请求或自行重试。

下面是放入 provider 的核心片段。这里的 `effort` 已通过 Schema 解码。

```ts
const config = { store: false, reasoningModel: false, reasoning: { effort } }
const overrides = yield * Effect.serviceOption(OpenAiLanguageModel.Config)
const effective = { model, ...config, ...Option.getOrUndefined(overrides) }

if (effective.model !== model) {
  return yield * new LlmError({ message: "DeepSeek override conflicts with model" })
}
if (effective.reasoning?.effort !== effort) {
  return yield * new LlmError({ message: "DeepSeek override conflicts with reasoning.effort" })
}
return yield * OpenAiLanguageModel.make({ model, config }).pipe(
  Effect.provideService(OpenAiClient.OpenAiClient, client)
)
```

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

### 先复现，再验收

离线探针已在两个调用入口复现模型被替换、档位被替换及字段消失。按合并结果检查后，冲突请求从每次一次降为零，同档位加 summary 和单独改输出上限仍各发送一次。探针使用模拟传输并返回 HTTP 400，只证明发送次数和请求体。以下成功路径及持久化行为留到实现时验证。

- [ ] 在 `examples/chatbot/DeepSeek.test.ts` 用本地 Responses 服务先写失败用例。SDK 是 chatbot 工作区的依赖，测试从该工作区导入 `OpenAiLanguageModel.withConfigOverride`，无需增加根依赖。用真实 `Llm.generate` 和 `Llm.stream` 消费结果，分别返回 JSON 和 SSE，核对请求体、次数、错误字段及成功响应。
- [ ] 修改工厂，跑通表中用例及所有合法、非法档位。先构造流，再给消费流的 Effect 注入覆盖。并发运行一条冲突请求和一条正常请求，服务端只应收到正常请求。
- [ ] 使用 AgentLoop 触发一次冲突，断言无出站请求、无工具执行、无新增成功用量。保持提示词和工具不变，显式切换模型或档位，分别断言 `requestPrefix` 摘要改变。旧用量跨会话复用的验证留到 M1.3。
- [ ] 回归 [Responses 工具调用](../test/agent/openai-responses.test.ts)，保持两次请求、一次工具执行。运行 `bun test examples/chatbot/DeepSeek.test.ts test/agent/{openai-responses,llm,context-usage}.test.ts` 和 `bun run check-types`。合并前评审 summary 单独覆盖时的报错行为。

## M1.2 复用配置和客户端

- [ ] M1.1 通过后，先记录表中各宿主在启动和首轮工具调用期间的客户端构造次数及请求数。
- [ ] 在现有 DeepSeek 模块内分开读取配置和创建客户端。对外保留 `{ model, provider }` 的使用方式。保留 `DEEPSEEK_MODEL`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_API_KEY` 及现有默认值。保留本地 HTTP 测试入口。
- [ ] 只改需要调整的调用方。混合运行时通过可处理的配置错误报告启动失败。长任务继续通过 HTTP 替身计数。保持 `agent-runtime` 与具体 SDK 的依赖边界。
- [ ] 单测覆盖缺失、空白 Key、无效 URL、模型名和配置优先级。用虚构值确认错误、日志和 Session 不暴露凭据。
- [ ] 用本地 Responses 服务启动 Chatbot，执行一次工具调用并取得最终回复。分别启动无效配置，确认启动错误指出字段且没有出站请求。
- [ ] 比较构造和发送次数。每次连接装配只创建一个客户端。重复请求时新增客户端或工具场景超过原有两次模型请求均失败。

## M1.3 验证运行时边界

- [ ] M1.2 通过后，记录同名冲突、注销、新请求和恢复会话的基线。变更范围限定在表中测试。
- [ ] 固化[注册生命周期实验](MODEL-PROVIDER-RESEARCH.md)。覆盖不同 App 隔离、重名失败保留原绑定、注销后重新注册、延迟消费流。检查 runtime 未直接引入具体 SDK。
- [ ] 暂停本地 HTTP 流，分别关闭注册 Scope 和请求 Scope。前者应阻止新调用，后者应中断在途请求。核对已输出内容和已执行工具没有被重放。
- [ ] 恢复同一个 JSONL 会话，保持消息和工具不变，分别更换模型和路由，确认两种更换都放弃旧用量。
- [ ] 在开发基线和改动后分别运行 [C7 离线长任务](INPUT-RESERVE.md) `bun examples/long-task/ReserveTask.ts`。检查工单号、编辑次数和任务结果。对比每组主模型和摘要调用次数，任何增加都需定位后再合入。执行 `bun run check`。这些验证不使用付费接口。

## 完成条件

三步分别通过检查后提交。M1 覆盖当前 Responses 接入路径。第二种协议、Provider 专有字段的完整持久化、同名部署热切换仍待单独验证。M2 再讨论窗口、输出限制和模型能力声明。
