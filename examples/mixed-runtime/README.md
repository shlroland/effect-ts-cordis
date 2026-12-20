# DSH 插件与原生 Chatbot 混跑

## 离线验证同一轮中的两种工具

在仓库根目录安装依赖后运行，无需 API Key。

```sh
bun examples/mixed-runtime/SharedTurn.ts
```

本地模拟模型在第一步请求 DSH 的 `load_workspace_dependencies` 和原生的 `uppercase`。第二步检查两项结果是否都进入模型请求。示例还会比对原生 Session 和 DSH Session 的日志。

## 使用 DeepSeek 运行混合 Chatbot

在仓库根目录安装依赖，设置 `DEEPSEEK_API_KEY`，然后启动 Chatbot。

```sh
bun install --frozen-lockfile
bun run examples/mixed-runtime/Chat.ts
```

默认通过 `https://api.deepseek.com/responses` 调用 `deepseek-flash`。可用 `DEEPSEEK_BASE_URL` 和 `DEEPSEEK_MODEL` 覆盖。

在 `You>` 后输入以下两句，每句回车一次。

```text
调用 load_workspace_dependencies，把工具返回的 Python 路径和 python-docx 版本告诉我。
调用 uppercase 把 hello world 转成大写，只回复工具结果。
```

第一轮应返回临时目录中的 Python 路径和 `1.2.0`。该路径指向示例为工具准备的占位文件。第二轮应返回 `HELLO WORLD`。输入 `/exit` 退出。

[`cordis.yml`](cordis.yml) 声明 npm 上的 `@deepseek-ai/dsh-tool-workspace-dependencies` 和它需要的服务。[`cordis.patch.yml`](cordis.patch.yml) 加入原生运行时。DSH 工具和 `uppercase` 从同一份 `Tools` 注册表交给 AgentLoop。原生 `SessionManager` 写入 DSH Session 的事件日志。

## 运行 DSH 原版核心插件

```sh
bun run examples/mixed-runtime/Dsh.ts
```

这个入口由 `@etsc/app-boot` 加载 [DSH 核心 profile](dsh-core/profile.toml)。`AgentLoop`、LLM 注册表、工具注册表、调用流水线和 Session 都来自 DSH npm 包。示例注册本地模型适配器，触发 `uppercase` 调用，再从 ETSC 创建的 Session 分支继续对话。运行此示例无需 API key。

## 用 DSH 原版运行时连 DeepSeek

在仓库根目录设置 `DEEPSEEK_API_KEY` 后运行下面的命令。

```sh
bun run examples/mixed-runtime/DshChat.ts
```

ETSC 加载 [Chatbot profile](dsh-chat/profile.toml)，由 DSH 的 `deepseek-official` provider 请求模型。默认模型是 `deepseek-flash`。用 `DEEPSEEK_MODEL` 更换模型，用 `DEEPSEEK_BASE_URL` 指定兼容 Anthropic Messages API 的网关。默认 Base URL 是 `https://api.deepseek.com/anthropic`，请求路径是 `/anthropic/v1/messages`。

输入「调用 `uppercase` 把 `hello world` 转成大写」。工具执行时终端会显示 `Tool> uppercase → HELLO WORLD`。再问「上轮工具返回了什么」，两轮共用一个 DSH Session。输入 `/exit` 或发送 EOF 退出。
