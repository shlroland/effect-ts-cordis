# @etsc/mcp-tools

Mount one plugin per trusted server alongside the runtime's Tools plugin.

```toml
[[plugins]]
id = "docs-mcp"
name = "@etsc/mcp-tools"

[plugins.config]
server = "learn"
url = "https://learn.microsoft.com/api/mcp"
allow = ["microsoft_docs_search"]
```

The model sees `mcp__learn__microsoft_docs_search`. See the [live Microsoft Learn example](../../examples/remote-tools/README.md). Use letters, digits and hyphens in server IDs. The complete name must fit 64 characters and contain only letters, digits, underscores and hyphens. Omit `allow` to expose every tool. Reload to refresh the directory.

For authenticated or local transports use `mcpToolsPlugin({ server: "docs", transport: () => createTransport() })`. Return a fresh, unconnected MCP SDK transport each time. The plugin owns the client and closes it on disposal. Keep secrets out of profile URLs.

Discovery runs at startup before tool permissions. Only configure trusted endpoints, schemas and descriptions. The optional permission policy receives action `mcp` and resource `learn/microsoft_docs_search` for every invocation regardless of arguments. Input validation uses Ajv 2020 without format checks. Results contain `content` and nullable `structuredContent`. The 64 KiB limit applies after SDK decoding. Each request times out after 30 seconds.
