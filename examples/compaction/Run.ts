import {
  agentLoopPlugin,
  Agents,
  agentsPlugin,
  Llm,
  llmPlugin,
  Model,
  sessionManagerPlugin,
  systemPromptPlugin,
  toolsPlugin
} from "@etsc/agent-runtime"
import { Plugin } from "@etsc/bun-plugin/auto"
import { ContextCompaction, contextCompactionPlugin } from "@etsc/context-compaction"
import { App } from "@etsc/core"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"

const budget = { contextWindow: 16000, outputReserve: 1000 }

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    sessionManagerPlugin(),
    llmPlugin(),
    toolsPlugin(),
    systemPromptPlugin(),
    agentLoopPlugin(),
    agentsPlugin(),
    contextCompactionPlugin({
      provider: "demo",
      model: "summary",
      summaryWindow: 8000,
      summaryOutputReserve: 500,
      keepRecentTurns: 1,
      automatic: budget
    })
  ))
  const llm = yield* app.registry.get(Llm)
  const ref = Model.make({ providerId: "demo", id: "chat" })
  yield* llm.registerProvider(ref.providerId, (model) =>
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
  const agents = yield* app.registry.get(Agents)
  const agent = yield* agents.create({ model: ref })
  const { session } = agent
  for (const text of ["Implement compaction and preserve original history. ".repeat(20), "Keep the latest turn."]) {
    yield* agent.send(text)
  }
  const compaction = yield* app.registry.get(ContextCompaction)
  const outcome = yield* compaction.compact(session, { model: ref, prompt: "" }, budget)
  yield* Effect.log(outcome.kind, yield* session.contextHistory)
  yield* agent.send("Continue.")
}))

await Effect.runPromise(program)
