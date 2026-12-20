import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { Llm, Model as RuntimeModel } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Config, Effect } from "effect"
import { FetchHttpClient } from "effect/http"

export const Model = Plugin.service("example/model")<{ readonly model: RuntimeModel.Ref }>()

export const ModelLive = Plugin.effect(Model, function*() {
  const llm = yield* Llm
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))
  const ref = RuntimeModel.make({ providerId: "deepseek", id: model })
  yield* llm.registerProvider(ref.providerId, (model) =>
    OpenAiLanguageModel.make({
      model,
      config: { store: false, reasoningModel: false, reasoning: { effort: "none" } }
    }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client)))
  return { model: ref }
}).pipe(Plugin.requires([Llm]))
