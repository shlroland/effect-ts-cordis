import { Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Console, Effect, Schema } from "effect"

export const Uppercase = Plugin.service("example/uppercase")<{ readonly name: string }>()

export const UppercaseLive = Plugin.effect(Uppercase, function*() {
  const tools = yield* Tools
  yield* tools.register({
    name: "uppercase",
    description: "Convert text to uppercase",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ text: Schema.String })),
    run: ({ text }) =>
      Effect.gen(function*() {
        const result = text.toUpperCase()
        yield* Console.log(`Tool uppercase: ${result}`)
        return result
      })
  })
  return { name: "uppercase" }
}).pipe(Plugin.requires([Tools]))
