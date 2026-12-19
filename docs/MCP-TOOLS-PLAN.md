# MCP 工具接入

1. 新建可选包 @etsc/mcp-tools。每个插件实例连接一个受信任的 MCP 服务。使用 SDK 处理握手和传输，配置入口支持 Streamable HTTP，代码入口允许宿主提供 transport。连接与插件同生命周期。
2. 启动时分页发现工具，限制页数，按可选名单筛选。注册 mcp__服务__工具，拒绝非法名称和冲突。向模型保留原始 JSON Schema，本地验证输入，权限动作 mcp，资源为 服务/工具。默认串行。
3. 转发调用与取消信号，映射协议错误、远程失败和超大结果。用内存传输验证发现、调用、校验、卸载。目录变更通过重载刷新。暂不管理 OAuth、进程配置和资源模板。

## 真实服务验证

[Microsoft Learn 实例](../examples/remote-tools/mcp/profile.toml) 使用 Streamable HTTP。运行 `bun run examples/remote-tools/Mcp.ts` 验证工具发现、参数校验和结构化文档结果。
