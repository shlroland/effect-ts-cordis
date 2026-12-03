import { Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"

const input = Schema.Struct({ text: Schema.String }).pipe(Schema.toStandardSchemaV1, Schema.toStandardJSONSchemaV1)

export const plugin = () =>
  Plugin.gen(function*() {
    const tools = yield* Tools
    yield* tools.register({
      name: "uppercase",
      description: "Convert text to uppercase",
      inputSchema: input,
      run: ({ text }) => Effect.succeed(text.toUpperCase())
    })
  }).pipe(Plugin.requires(Tools))
