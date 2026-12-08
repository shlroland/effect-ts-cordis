import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import type { LlmProvider } from "@etsc/agent-runtime"
import { Config, Effect } from "effect"
import { FetchHttpClient } from "effect/http"

export const deepSeek = Effect.gen(function*() {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))
  const provider: LlmProvider = (model) =>
    OpenAiLanguageModel.make({
      model,
      config: { store: false, reasoningModel: false, reasoning: { effort: "none" } }
    }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
  return { model, provider }
})
