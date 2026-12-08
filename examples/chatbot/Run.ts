import { Agents, Llm, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Effect } from "effect"
import { deepSeek } from "./DeepSeek.ts"
import { chatInTerminal, reportChatbotError } from "./Terminal.ts"

export { reportChatbotError } from "./Terminal.ts"

const chat = Effect.fnUntraced(function*(profile: Parameters<typeof boot>[0]) {
  const { model, provider } = yield* deepSeek

  const { launched } = yield* boot(profile)
  const llm = yield* launched.registry.get(Llm)
  const agents = yield* launched.registry.get(Agents)
  yield* llm.registerProvider("deepseek", provider)
  const sessionId = process.argv[2]
  const agent = yield* agents.create({ provider: "deepseek", model, ...(sessionId === undefined ? {} : { sessionId }) })
  yield* chatInTerminal(
    `Chatting with ${model} (session ${agent.session.id})`,
    (text, onOutput) => agent.send(text).pipe(withOutput(onOutput))
  )
})

export const runChatbot = (profile: Parameters<typeof boot>[0]) => Effect.runPromise(Effect.scoped(chat(profile)))

if (import.meta.main) {
  await runChatbot({ profileDir: import.meta.dir }).catch(reportChatbotError)
}
