# 用 Model.Ref 统一模型选择

## 背景

宿主选择的模型同时影响提示模板、输入预算和实际请求。过去 `provider`、`model` 和 `reasoningEffort` 分散在调用参数中。两个 ID 都是字符串，传反时编译器无法发现，刷新请求时也可能漏掉推理档位。SDK 如果在计量后覆盖模型名或档位，还会使 Session 保存的用量指纹指向另一个请求。

## 决策

在 `@etsc/agent-runtime` 定义 [Provider.Id](../../packages/agent-runtime/src/Provider.ts)、[Model.Id 和 Model.Ref](../../packages/agent-runtime/src/Model.ts)。借鉴 [OpenCode 的模型引用](../MODEL-PROVIDER-RESEARCH.md#provider-和模型名的类型提示)，用 Effect Schema 品牌区分应用内的路由 ID 和供应商的模型 ID。推理档位沿用可选的 `reasoningEffort`，省略时由供应商处理默认值。

- 手写配置使用 `Model.make({ providerId, id, reasoningEffort })`。外部配置用 `Schema.decodeUnknownEffect(Model.Ref)` 解码，调用方处理失败。
- 已有品牌 ID 时使用 `Model.Ref.make` 或直接构造 `Model.Ref`。TypeScript 能发现这两种 ID 传反。品牌在运行时仍是字符串，无法检测两个原始字符串传反，也无法证明路由存在或模型可用。
- [Llm](../../packages/agent-runtime/src/Llm.ts) 按 `Provider.Id` 注册工厂。生成或消费流时才解析路由，向工厂传入 `Model.Id` 和可选档位。注册者的 Scope 管理路由，客户端与凭据留在工厂一侧。应用无需在全局类型里声明动态路由。

### 模型选择的生命周期

[原生 Agent](../../packages/agent-runtime/src/Agents.ts) 在创建时复制并冻结模型引用，公开为 `agent.model`。宿主恢复 Session 时重新指定模型。每轮的 [AgentLoop](../../packages/agent-runtime/src/AgentLoop.ts) 将同一引用传给计量、刷新和模型请求。提示模板仍使用路由名和模型名两个字符串。

沿用 [ADR 0007](0007-headless-connections.md) 的宿主所有权。宿主创建和释放 Agent，`Terminal.run(agent)` 只管理终端输入输出，Headless 连接只管理自己的订阅。[原生 Web 适配器](../../examples/mixed-runtime/WebAgent.ts) 由 DSH 管理会话，每轮开始时读取 DSH 选择，沿用 Web 插件注册的 ETSC 路由。下一轮可以切换模型或档位。

[压缩插件](../../packages/context-compaction/src/ContextCompaction.ts) 从原有配置单独构造摘要模型引用。摘要走 `Llm.generate`，不继承主请求的工具和推理档位。压缩后刷新主请求，继续使用本轮选择的对话模型。

### 兼容性

这是 TypeScript 调用接口变更。宿主改用 `agents.create({ model: ref })`，直接调用 AgentLoop 和 Llm 的代码也传同一种引用。没有在运行时保留两套可能互相冲突的选择字段。

沿用 [ADR 0008](0008-token-meter.md) 的计量规则。[requestPrefix](../../packages/agent-runtime/src/ProviderUsage.ts) 在计算 SHA-256 前按原顺序写入 `provider`、`model`、`reasoningEffort`、`tools` 和 `messages`，缺省档位仍省略。JSONL 沿用既有记录格式，恢复不需要重写旧记录。前缀命中时只计一次已报告的输入总量，缓存分项已包含在内。更换路由、模型、档位或改写已覆盖消息后重新估算。

## 验证与限制

[迁移回归测试](../../test/agent/model-compat.test.ts) 使用 `717bbfa` 写出的[两轮 JSONL](../../test/agent/fixtures/model-717bbfa.jsonl)。旧版和新版分别从同一份日志继续对话，比较用量、调用顺序、新指纹和可见历史。用量来自本地模拟，数值只用于固定回归场景。

| 对话窗口 | 摘要请求 | 对话请求 | 对话输入计量                                        |
| -------- | -------- | -------- | --------------------------------------------------- |
| 4096     | 0        | 1        | 旧输入 900（含缓存读取 600）加新增估算 12，合计 912 |
| 1000     | 1        | 1        | 摘要覆盖第一轮，刷新后全量估算 58                   |

路由名和模型名相同的部署可能有不同的计量规则。指纹没有编码部署版本，也不验证任意 HTTP 中间件对请求的改写。[DeepSeek 工厂](../../examples/chatbot/DeepSeek.ts) 会在发送前拒绝与本次选择冲突的模型和档位。其他适配器需要分别验证。
