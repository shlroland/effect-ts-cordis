import { ToolError } from "@etsc/agent-runtime"
import { Schema } from "effect"
import { https, read, type Request } from "./WebHttp.ts"

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  results: Schema.Array(Schema.Struct({
    url: Schema.String,
    title: Schema.String,
    content: Schema.optional(Schema.NullOr(Schema.String))
  }))
})))

export const mwmblSearch = (request: Request) => async (query: string, limit: number, signal: AbortSignal) => {
  const url = new URL("https://api.mwmbl.org/api/v2/search/")
  url.searchParams.set("q", query)
  const response = await request(url.href, {
    signal,
    credentials: "omit",
    redirect: "error",
    headers: { accept: "application/json" }
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ToolError({ message: `Mwmbl search failed (HTTP ${response.status})` })
  }
  const body = await read(response, 512 * 1024)
  if (body.truncated || body.type !== "application/json") throw new ToolError({ message: "Invalid Mwmbl response" })
  const hits = []
  for (const { url, title, content } of decode(body.text).results) {
    const link = https(url)
    if (!link || link.href.length > 4096 || !title.trim()) continue
    hits.push({ title: title.slice(0, 512), url: link.href, snippet: content?.slice(0, 2048) ?? "" })
    if (hits.length === limit) break
  }
  return hits
}
