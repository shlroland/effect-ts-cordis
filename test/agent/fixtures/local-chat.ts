import { Agents, Llm, LlmError, Model } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { ConfigProvider, Effect } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"
import * as Terminal from "../../../examples/chatbot/Terminal.ts"
import { modelStream } from "../model-stream.ts"

const chat = Effect.gen(function*() {
  const { launched: { registry } } = yield* boot({ profileDir: join(import.meta.dir, "../profile") })
  const llm = yield* registry.get(Llm)
  const agents = yield* registry.get(Agents)
  const ref = Model.make({ providerId: "internal", id: "demo" })
  let failFirst = process.argv.includes("--fail-first")
  yield* llm.registerProvider(ref.providerId, (model) => {
    if (failFirst) {
      failFirst = false
      return Effect.fail(new LlmError({ message: "Test provider unavailable" }))
    }
    return LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: ({ prompt }) => {
        const turns = prompt.content.flatMap((message) => message.role === "user" ? message.content : []).length
        return modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: `${model} turn ${turns}` }]))
      }
    })
  })
  const result = yield* Effect.scoped(Effect.gen(function*() {
    const agent = yield* agents.create({ model: ref })
    const exit = yield* Effect.exit(Terminal.run(agent))
    if ((yield* agents.get(agent.id)) !== agent) throw new Error("Terminal released the host's agent")
    if (process.argv.includes("--follow-up")) {
      const reply = yield* agent.send("Continue from the host")
      process.stdout.write(`Host> ${reply}\n`)
    }
    return exit
  }))
  if ((yield* agents.list).length > 0) throw new Error("Agent outlived its host scope")
  return yield* result
})

await Effect.runPromise(chat.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))), Effect.scoped))
  .catch(Terminal.reportChatbotError)
