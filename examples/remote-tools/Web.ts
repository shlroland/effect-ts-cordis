import { Console, Effect, Schema } from "effect"
import { deepStrictEqual, ok } from "node:assert/strict"
import { openProfile } from "./Profile.ts"

const Hits = Schema.Array(Schema.Struct({
  title: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  snippet: Schema.String
}))
const Page = Schema.Struct({ text: Schema.NonEmptyString, truncated: Schema.Boolean })

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const tools = yield* openProfile("web")
  deepStrictEqual(tools.definitions.map((tool) => tool.name).sort(), ["web_fetch", "web_search"])
  const denied = yield* Effect.flip(tools.execute("web_search", { query: "other" }))
  ok(denied.message.includes("Approval unavailable"))
  const query = "typescript"
  const result = yield* tools.execute("web_search", { query, limit: 3 })
  const hits = yield* Schema.decodeUnknownEffect(Hits)(result)
  ok(hits.length > 0 && hits.length <= 3)
  ok(hits.every(({ url }) => new URL(url).protocol === "https:"))
  ok(hits.some(({ title }) => title.toLowerCase().includes(query)))
  yield* Console.log({ query, count: hits.length, links: hits.map(({ url }) => url) })

  const url = "https://www.typescriptlang.org/"
  const page = yield* Schema.decodeUnknownEffect(Page)(yield* tools.execute("web_fetch", { url }))
  ok(page.text.includes("TypeScript"))
  yield* Console.log({ url, bytes: new TextEncoder().encode(page.text).length, truncated: page.truncated })
})))
