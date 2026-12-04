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
