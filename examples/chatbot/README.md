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

交互式终端启动时会打印模型名和 Session ID。退出后带上同一个 ID 即可继续。

```sh
bun run examples/chatbot/Run.ts <session-id>
```

## 使用自己的 Provider

宿主选择模型并创建 Agent，然后把 Agent 交给 [Terminal.run](Terminal.ts)。下面的函数使用已启动的应用提供的服务，调用方传入自定义 Provider。

```ts
import { type Agents, type Llm, type LlmProvider, Model } from "@etsc/agent-runtime"
import { Effect } from "effect"
import * as Terminal from "./Terminal.ts"

const chat = Effect.fnUntraced(
  function*(llm: typeof Llm.Service, agents: typeof Agents.Service, provider: LlmProvider) {
    const model = Model.make({ providerId: "internal", id: "demo" })
    yield* llm.registerProvider(model.providerId, provider)
    const agent = yield* agents.create({ model })
    yield* Terminal.run(agent)
  },
  Effect.scoped
)
```

如果 profile 插件已注册 `internal`，省略注册步骤即可。终端只读取 `agent.id`、`agent.model` 和 `agent.send`。输入 `/exit` 或发送 EOF 时，终端关闭输入接口。上例随后退出宿主作用域，释放 Agent 和本次注册。长驻应用可以在外层作用域创建 Agent，终端返回后继续用 `agent.send` 发送消息。

[本地示例](../../test/agent/fixtures/local-chat.ts) 使用内存模型，无需 API Key。运行 `bun test/agent/fixtures/local-chat.ts`，输入两行文字可查看同一会话的轮次。
