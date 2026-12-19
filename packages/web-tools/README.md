# @etsc/web-tools

Mount alongside the runtime's Tools plugin. This profile enables reading raw text, HTML and JSON.

```toml
[[plugins]]
id = "web"
name = "@etsc/web-tools"

[plugins.config]
origins = ["https://example.org"]
maxBytes = 65536
```

Each HTTPS origin grants access to all paths and queries. Redirects are rejected. Use trusted origins and enforce DNS and network restrictions at the host. A custom request function must honor the abort signal and redirect policy. The limit applies to UTF-8 body bytes before JSON escaping. Check `truncated` before treating a response as complete.

To enable [Mwmbl web search](https://developer.mwmbl.org/) without an API key, add `searchProvider = "mwmbl"` under `[plugins.config]`. Omit `origins` for search only. The same option works in `webToolsPlugin({ searchProvider: "mwmbl" })`.

The built-in provider sends the query to `https://api.mwmbl.org/api/v2/search/` using the configured request function. This endpoint is independent of the fetch origins. Use `web_search` permission rules to control what leaves the host. Responses are capped at 512 KiB, filtered for HTTPS links without credentials, then limited to the requested number. HTTP 429 is reported without retry. Run the [live example](../../examples/remote-tools/README.md) from the repository root.

Alternatively, supply a custom search function and omit `searchProvider`.

```ts
import { webToolsPlugin } from "@etsc/web-tools"

const web = webToolsPlugin({
  origins: ["https://example.org"],
  search: async (query, limit, signal) => {
    const hits = await provider.search(query, { limit, signal })
    return hits.map(({ title, url, snippet }) => ({ title, url, snippet }))
  }
})
```

The provider returns HTTPS links with titles (512 characters) and snippets (2048 characters). Search does not grant fetch access. Both calls time out after 15 seconds. With a permission policy, use action `web_fetch` with the normalized URL or `web_search` with the query. Avoid secrets in either field. Treat returned content as untrusted data.
