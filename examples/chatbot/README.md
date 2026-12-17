# 终端 Chatbot

在仓库根目录安装依赖，并在环境中设置 `DEEPSEEK_API_KEY`。

```sh
bun install --frozen-lockfile
bun run examples/chatbot/Run.ts
```

默认通过 `https://api.deepseek.com/responses` 调用 `deepseek-flash`，目前对应 DeepSeek-V4.1-Flash-1017。可以用 `DEEPSEEK_BASE_URL` 指定兼容 Responses API 的服务地址，用 `DEEPSEEK_MODEL` 指定模型。示例以非思考模式运行多轮工具调用。

```sh
DEEPSEEK_BASE_URL="https://your-gateway.example/v1" \
DEEPSEEK_MODEL="deepseek-flash" \
  bun run examples/chatbot/Run.ts
```

启动时会检查配置，错误信息包含字段名和要求，省略配置原值。修正后重启即可生效。

- `DEEPSEEK_API_KEY` 必填，只接受不含空格的可见 ASCII 字符。不会自动修剪首尾空格。
- `DEEPSEEK_MODEL` 支持自定义模型名，不能只有空白或带首尾空白。
- `DEEPSEEK_BASE_URL` 使用 HTTP(S) 基址，允许路径和尾斜杠。不要包含登录凭据、查询参数或片段。客户端会自动追加 `/responses`。

默认环境变量提供器将空字符串视为缺失。模型名和基址缺失时使用默认值，缺少 Key 时启动失败。

每行输入触发一次 `AgentLoop.runTurn`。同一进程中的多轮对话共享一个内存 Session。输入 `/exit` 或发送 EOF 结束对话。系统提示由 [`profile.toml`](profile.toml) 提供。

在 `runtime` 条目的 `config` 里可以设置 `personaPrefix` 和 `personaSuffix`。前缀放在基础 `systemPrompt` 之前，后缀放在注册的提示词片段之后。两者支持 `{{model}}`、`{{provider}}` 和 `{{sessionId}}`。

```toml
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"
[plugins.config]
personaPrefix = "You are a coding assistant powered by {{model}}."
systemPrompt = "Respond in the user's language."
personaSuffix = "Keep the final answer concise."
```

AgentLoop 收到完整工具参数后即可执行工具，同时继续读取模型流。要在终端试用已注册的原生工具和 DSH 工具，可以运行 [混合运行时示例](../mixed-runtime/README.md)。

要在重启后续聊，把 `profile.toml` 中的内存后端条目替换为 JSONL 后端。已有 profile 可将 `runtime` 条目里原来的 `config.sessionPersistence` 移到这个独立条目的 `config`。沿用原来的 `root` 和 `compression` 就能继续读取旧日志。相对路径从启动目录解析。

```toml
[[plugins]]
id = "session-persistence"
name = "@etsc/session-persistence-jsonl"
config = { root = ".etsc/sessions" }
```

启动时会打印 Session ID。退出后带上同一个 ID 即可继续。

```sh
bun run examples/chatbot/Run.ts <session-id>
```

## 使用自己的 Provider

在已经启动的应用中，从 [Terminal.ts](Terminal.ts) 导入 `chatWithAgent`。宿主提供 `Agents` 服务和模型选择。从 `@etsc/agent-runtime` 导入 `Agents`、`Llm` 和 `Model`。以下片段假设 `provider` 是你创建的 `LlmProvider`。

```ts
const llm = yield * launched.registry.get(Llm)
const agents = yield * launched.registry.get(Agents)
const model = Model.make({ providerId: "internal", id: "demo" })
yield * llm.registerProvider(model.providerId, provider)
yield * chatWithAgent(agents, { model })
```

如果 profile 插件已注册 `internal`，可以直接调用 `chatWithAgent`。它不会读取 DeepSeek 配置。退出终端时只释放本次对话的 Agent，应用和注册由宿主管理。

[本地示例](../../test/agent/fixtures/local-chat.ts) 使用内存模型，无需 API Key。运行 `bun test/agent/fixtures/local-chat.ts`，输入两行文字可查看同一会话的轮次。
