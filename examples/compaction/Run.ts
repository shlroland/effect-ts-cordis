import {
  AgentLoop,
  agentLoopPlugin,
  Llm,
  llmPlugin,
  SessionManager,
  sessionManagerPlugin,
  systemPromptPlugin,
  toolsPlugin
} from "@etsc/agent-runtime"
import { ContextCompaction, contextCompactionPlugin } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    sessionManagerPlugin(),
    llmPlugin(),
    toolsPlugin(),
    systemPromptPlugin(),
    agentLoopPlugin(),
    contextCompactionPlugin({
      provider: "demo",
      model: "summary",
      summaryWindow: 8000,
      summaryOutputReserve: 500,
      keepRecentTurns: 1
    })
  ))
  const llm = yield* app.registry.get(Llm)
  yield* llm.registerProvider("demo", (model) =>
    LanguageModel.make({
      generateText: () =>
        Effect.succeed([
          {
            type: "text",
            text: model === "summary"
              ? "The user is implementing compaction. Preserve original history and recent turns."
              : "Acknowledged."
          },
          { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
        ]),
      streamText: () =>
        Stream.make({ type: "text-delta", id: "reply", delta: "Acknowledged." }, {
          type: "finish",
          reason: "stop",
          usage: { inputTokens: {}, outputTokens: {} }
        })
    }))
  const session = yield* (yield* app.registry.get(SessionManager)).create
  const loop = yield* app.registry.get(AgentLoop)
  for (const text of ["Implement compaction and preserve original history. ".repeat(20), "Keep the latest turn."]) {
    yield* loop.runTurn({ session, provider: "demo", model: "chat", text })
  }
  const compaction = yield* app.registry.get(ContextCompaction)
  const budget = { contextWindow: 16000, outputReserve: 1000 }
  const outcome = yield* compaction.compact(session, { provider: "demo", model: "chat", prompt: "" }, budget)
  yield* Effect.log(outcome.kind, yield* session.contextHistory)
  yield* compaction.withAutomatic(loop.runTurn({ session, provider: "demo", model: "chat", text: "Continue." }), budget)
}))

await Effect.runPromise(program)
