# M1 让模型选择、用量计量和实际请求一致

目标是让宿主选定的模型和推理档位贯穿预算检查、前缀校验和 HTTP 请求。Chatbot、混合运行时和长任务继续使用 Effect AI 的 Responses 客户端。

按下表依次提交，开发基线为 `5cc4965`。编号用于规划，尚未开 PR。

| 步骤                | 依赖         | 改动范围                                                                                                                                                            | 合并前评审                     |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| M1.1 明确请求选择   | 当前开发基线 | `examples/chatbot/DeepSeek.ts`、`test/agent/openai-responses.test.ts`                                                                                               | 确认隐式换模型的调用将收到错误 |
| M1.2 收拢连接配置   | M1.1         | `examples/chatbot/{DeepSeek,Run}.ts`、`examples/chatbot/README.md`、`examples/mixed-runtime/WebRuntime.ts`、`examples/long-task/{Live,CapacityProbe}.ts` 和相关测试 | 确认非法配置的启动错误和默认值 |
| M1.3 验证注册与恢复 | M1.2         | `test/agent/{llm,openai-responses,context-usage,long-task-live,capacity-probe}.test.ts`、`test/architecture/dependencies.test.ts`                                   | 沿用现有接口与交互             |

## 选择由谁负责

- 宿主装配时解析连接地址、凭据和默认模型。连接使用一个 `OpenAiClient`，凭据仅在客户端构造时使用。
- [LlmRequest](../packages/agent-runtime/src/Llm.ts#L45-L58) 中的 `provider`、`model`、`reasoningEffort` 决定本次请求。路由名可以是 `deepseek`、`task` 或 `probe`。不同部署使用不同路由名。暂不支持同名路由在恢复会话时切换到另一种计量方式。
- [AgentLoop](../packages/agent-runtime/src/AgentLoop.ts#L212-L219) 在消费流之前计算[用量指纹](../packages/agent-runtime/src/ProviderUsage.ts#L26-L44)。[Llm](../packages/agent-runtime/src/Llm.ts#L88-L122) 随后按路由名解析工厂。工厂只能把已选参数转换为 SDK 表示。DeepSeek 将缺省和 `off` 映射为 `none`。指纹继续保留请求原值，语义等价的不同写法可能少复用一次前缀。
- 配置和请求都沿用现有入口。固定模型可由 `Model.make` 提供 Layer，但 [Effect AI 实验](EFFECT-AI-EXTENSIONS.md) 已验证，仅切换到 Model 仍允许实际请求与 ModelName 不一致。动态宿主保留 `Llm.registerProvider` 的重名检查和 Scope 释放。暂不增加注册表、模型缓存、透明降级或公开适配器包。

## M1.1 在发送前检查模型冲突

- [ ] 以当前开发基线运行本地 HTTP 替身，先复现声明 `m-a/low` 却发送 `m-b/low` 或 `m-a/high`。记录 generate 和 stream 各自的请求数。
- [ ] 在范围表中的 DeepSeek 工厂和 Responses 测试增加检查。读取调用上下文中的 `OpenAiLanguageModel.Config`，比较实际生效的模型和推理档位。覆盖冲突时返回可处理的 `LlmError`，只报告字段名。允许同值覆盖和单独设置输出上限。
- [ ] 单测覆盖缺省、off、合法档位、非法档位、冲突覆盖、只覆盖 reasoning 其他字段、并发调用。确保浅合并不会悄悄抹去已选档位。
- [ ] 通过真实 `Llm.generate` 和 `Llm.stream` 请求本地 Responses 服务。核对接收的 JSON。发生冲突时，服务端没有收到请求，Session 没有新增成功用量。显式切换请求模型后旧前缀失效。
- [ ] 对照同一场景修改前后的 HTTP 发送次数。正常单次调用基线为一次，超过一次即失败。冲突调用从一次降为零，任何发送均失败。

离线原型已复现问题。每种冲突在现有 generate 和 stream 路径各发送一次，加入口校验后均为零。只改输出上限时各发送一次。测试替身返回 HTTP 400 以终止请求，成功响应和 Session 记录仍待验证。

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
