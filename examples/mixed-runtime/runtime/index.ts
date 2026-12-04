import { createUserMessage } from "@deepseek-ai/dsh-llm"
import { appendPluginRecord, Session } from "@deepseek-ai/dsh-session"
import {
  agentLoopPlugin,
  agentsPlugin,
  llmPlugin,
  type SessionEvent as NativeSessionEvent,
  sessionsPlugin,
  systemPromptPlugin,
  Tools
} from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"

declare module "@deepseek-ai/dsh-session/types" {
  interface PluginRecordMap {
    "plugin:etsc/session-event": NativeSessionEvent
  }
}

const sessions = sessionsPlugin({
  createUserMessage: (text) => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } }),
  appendNativeRecord: (session, type, event) => {
    if (!(session instanceof Session)) throw new TypeError("Expected a DSH Session")
    appendPluginRecord(session, type, event)
  }
})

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
