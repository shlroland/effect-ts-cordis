import type { AgentEvent } from "@etsc/agent-headless"
import { Agents, Llm, Model, Tools } from "@etsc/agent-runtime"
import type { App } from "@etsc/core"
import { Console, Effect, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"

export const task = "Run the sample tests and summarize the result."

export const createAgent = Effect.fnUntraced(function*(app: App.Launched) {
  const tools = yield* app.registry.get(Tools)
  yield* tools.register({
    name: "sample_tests",
    description: "Check the in-memory sample suite",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
    permission: { action: "test", resolve: () => Effect.succeed({ resource: "sample" }) },
    run: () =>
      Effect.sync(() => {
        const checks = ["passed", "passed", "failed"]
        const passed = checks.filter((outcome) => outcome === "passed").length
        return `${passed} passed, ${checks.length - passed} failed.`
      })
  })

  const llm = yield* app.registry.get(Llm)
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("This example uses streaming"),
    streamText: ({ prompt }) => {
      const previous = prompt.content.findLast((message) => message.role === "tool")
      const result = previous?.content.find((part) => part.type === "tool-result")
      const finish = { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } } as const
      if (!result) {
        return Stream.make({ type: "tool-call", id: "suite", name: "sample_tests", params: {} }, finish)
      }
      const followUp = prompt.content.at(-1)?.role === "user"
      return Stream.make(
        { type: "text-delta", id: "reply", delta: followUp ? "Previous run — " : "Sample suite — " },
        { type: "text-delta", id: "reply", delta: String(result.result) },
        finish
      )
    }
  })
  const ref = Model.make({ providerId: "local", id: "demo" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const agents = yield* app.registry.get(Agents)
  return yield* agents.create({ model: ref })
})

export type Render = (event: AgentEvent) => Effect.Effect<void>

export const printEvent: Render = (event) => {
  switch (event.kind) {
    case "tool-queued":
    case "tool-started":
      return Console.log(event.kind, event.name)
    case "tool-result":
      return Console.log(event.kind, event.result.kind)
    case "approvals-changed":
      return Console.log("Refresh approvals")
    case "text-delta":
      return Effect.sync(() => {
        process.stdout.write(event.text)
      })
    case "turn-ended":
      return Console.log("\nTurn", event.status)
    default:
      return Effect.void
  }
}
