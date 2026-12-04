import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat"
import { AgentLoop, Llm, Sessions } from "@etsc/agent-runtime"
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
  const loop = yield* launched.registry.get(AgentLoop)
  const sessions = yield* launched.registry.get(Sessions)
  yield* llm.registerProvider(
    "deepseek",
    (model) =>
      OpenAiLanguageModel.make({ model, config: { thinking: { type: "disabled" } } }).pipe(
        Effect.provideService(OpenAiClient.OpenAiClient, client)
      )
  )
  const session = yield* sessions.open
  yield* chatInTerminal(
    `Chatting with ${model}`,
    (text) => loop.runTurn({ session, text, provider: "deepseek", model })
  )
})

export const runChatbot = (profile: Parameters<typeof boot>[0]) => Effect.runPromise(Effect.scoped(chat(profile)))

if (import.meta.main) {
  await runChatbot({ profileDir: import.meta.dir }).catch(reportChatbotError)
}
