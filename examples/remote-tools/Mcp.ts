import { Console, Effect, Schema } from "effect"
import { deepStrictEqual, ok } from "node:assert/strict"
import { openProfile } from "./Profile.ts"

const Response = Schema.Struct({
  structuredContent: Schema.Struct({
    results: Schema.Array(Schema.Struct({ title: Schema.NonEmptyString, contentUrl: Schema.NonEmptyString }))
  })
})

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const tools = yield* openProfile("mcp")
  const name = "mcp__learn__microsoft_docs_search"
  deepStrictEqual(tools.definitions.map((tool) => tool.name), [name])
  const invalid = yield* Effect.flip(tools.execute(name, { query: 123 }))
  ok(invalid.message.includes("Invalid input"))
  const query = "Azure Functions TypeScript quickstart"
  const result = yield* tools.execute(name, { query })
  const { structuredContent: { results } } = yield* Schema.decodeUnknownEffect(Response)(result)
  ok(results.some((hit) => new URL(hit.contentUrl).origin === "https://learn.microsoft.com"))
  yield* Console.log({ name, query, count: results.length, first: results[0] })
})))
