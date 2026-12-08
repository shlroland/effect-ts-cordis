# 终端 Chatbot

在仓库根目录安装依赖，并在环境中设置 `DEEPSEEK_API_KEY`。

```sh
bun install --frozen-lockfile
bun run examples/chatbot/Run.ts
```

默认使用 `https://api.deepseek.com` 和 `deepseek-flash`。可以用 `DEEPSEEK_BASE_URL` 指定兼容 DeepSeek Chat Completions 的服务地址，用 `DEEPSEEK_MODEL` 指定模型。程序会在 Base URL 后追加 `/chat/completions`，并关闭思考模式。

```sh
DEEPSEEK_BASE_URL="https://your-gateway.example/v1" \
DEEPSEEK_MODEL="deepseek-flash" \
  bun run examples/chatbot/Run.ts
```

每行输入触发一次 `AgentLoop.runTurn`。同一进程中的多轮对话共享一个内存 Session。输入 `/exit` 或发送 EOF 结束对话。系统提示由 [`profile.toml`](profile.toml) 提供。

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
