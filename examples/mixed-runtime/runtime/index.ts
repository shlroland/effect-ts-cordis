import { agentLoopPlugin, agentsPlugin, llmPlugin, systemPromptPlugin, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { sessions } from "./Sessions.ts"

const uppercase = Plugin.gen(function*() {
  const tools = yield* Tools
  yield* tools.register({
    name: "uppercase",
    description: "Convert text to uppercase",
    inputSchema: Schema.Struct({ text: Schema.String }).pipe(Schema.toStandardSchemaV1, Schema.toStandardJSONSchemaV1),
    run: ({ text }) => Effect.succeed(text.toUpperCase())
  })
}).pipe(Plugin.requires(Tools))

export const plugin = () =>
  Plugin.mergeAll(sessions, uppercase, llmPlugin(), systemPromptPlugin(), agentLoopPlugin(), agentsPlugin())
