import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat"
import { Agents, Llm, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Config, Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { chatInTerminal, reportChatbotError } from "./Terminal.ts"

export { reportChatbotError } from "./Terminal.ts"

const chat = Effect.fnUntraced(function*(profile: Parameters<typeof boot>[0]) {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))

  const { launched } = yield* boot(profile)
  const llm = yield* launched.registry.get(Llm)
  const agents = yield* launched.registry.get(Agents)
  yield* llm.registerProvider(
    "deepseek",
    (model) =>
      OpenAiLanguageModel.make({ model, config: { thinking: { type: "disabled" } } }).pipe(
        Effect.provideService(OpenAiClient.OpenAiClient, client)
      )
  )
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
