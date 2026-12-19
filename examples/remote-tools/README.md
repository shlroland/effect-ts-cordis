# 远程工具实测

在仓库根目录运行。两条命令各自启动一个 TOML 配置，等待插件和权限策略就绪，再通过模型可见的工具快照执行。它们会访问公网，无需模型或 API 密钥。常规 `bun test` 使用离线测试。

## Microsoft Learn MCP

```sh
bun run examples/remote-tools/Mcp.ts
```

[配置](mcp/profile.toml) 只开放 [Microsoft Learn MCP](https://learn.microsoft.com/en-us/training/support/mcp-developer-reference) 的 `microsoft_docs_search`。示例检查工具发现和参数校验，再发送 `Azure Functions TypeScript quickstart`，验证结构化结果包含 Learn 文档链接。权限作用于工具，允许这个工具就允许向它发送其他查询。

公网握手和工具发现有时会超过加载器默认的 5 秒。[示例宿主](Profile.ts) 仅在启动 MCP 配置时通过 `Effect.provideService(PluginActivationTimeout, "65 seconds")` 调整每个插件的等待时间。MCP 每次请求仍限时 30 秒。连接被重置时可重新运行这个只读示例，插件不会自动重放工具调用。

## Mwmbl 网页搜索

```sh
bun run examples/remote-tools/Web.ts
```

[配置](web/profile.toml) 只允许搜索 `typescript` 和读取 TypeScript 官网首页。示例先检查其他查询被拒绝，再调用 [Mwmbl](https://developer.mwmbl.org/) 验证相关标题和 HTTPS 链接，最多显示三条。最后独立读取预设主页，检查正文并打印截断状态。搜索结果不会自动获得读取许可。

结果及排序随服务更新。匿名搜索受服务限流，出现 HTTP 429 时请稍后重试。工具返回的网页内容只作为数据处理。
