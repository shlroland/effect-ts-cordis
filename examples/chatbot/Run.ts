import { Agents, Llm, Model } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Effect } from "effect"
import { deepSeek } from "./DeepSeek.ts"
import * as Terminal from "./Terminal.ts"

export { reportChatbotError } from "./Terminal.ts"

const chat = Effect.fnUntraced(function*(profile: Parameters<typeof boot>[0]) {
  const { model, provider } = yield* deepSeek

  const { launched } = yield* boot(profile)
  const llm = yield* launched.registry.get(Llm)
  const agents = yield* launched.registry.get(Agents)
  const ref = Model.make({ providerId: "deepseek", id: model })
  yield* llm.registerProvider(ref.providerId, provider, { supportsMaxOutputTokens: true })
  const sessionId = process.argv[2]
  const agent = yield* agents.create({ model: ref, ...(sessionId === undefined ? {} : { sessionId }) })
  yield* Terminal.run(agent)
})

export const runChatbot = (profile: Parameters<typeof boot>[0]) => Effect.runPromise(Effect.scoped(chat(profile)))

if (import.meta.main) {
  await runChatbot({ profileDir: import.meta.dir }).catch(Terminal.reportChatbotError)
}
