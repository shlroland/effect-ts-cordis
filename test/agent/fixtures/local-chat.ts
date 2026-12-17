import { Agents, Llm, Model } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { ConfigProvider, Effect } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"
import { chatWithAgent } from "../../../examples/chatbot/Terminal.ts"
import { modelStream } from "../model-stream.ts"

const chat = Effect.gen(function*() {
  const { launched: { registry } } = yield* boot({ profileDir: join(import.meta.dir, "../profile") })
  const llm = yield* registry.get(Llm)
  const agents = yield* registry.get(Agents)
  const ref = Model.make({ providerId: "internal", id: "demo" })
  yield* llm.registerProvider(ref.providerId, (model) =>
    LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: ({ prompt }) => {
        const turns = prompt.content.filter((message) => message.role === "user").length
        return modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: `${model} turn ${turns}` }]))
      }
    }))
  yield* chatWithAgent(agents, { model: ref })
  if ((yield* agents.list).length > 0) throw new Error("Terminal left its agent running")
})

await Effect.runPromise(chat.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))), Effect.scoped))
