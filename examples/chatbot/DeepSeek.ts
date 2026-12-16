import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { LlmError, type LlmProvider } from "@etsc/agent-runtime"
import { Config, Effect, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"

const decodeReasoningEffort = Schema.decodeUnknownEffect(Schema.Literals(["none", "low", "high", "max"]))

export const deepSeek = Effect.gen(function*() {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))
  const provider: LlmProvider = Effect.fnUntraced(function*(model, options) {
    const requested = options?.reasoningEffort ?? "none"
    const effort = yield* decodeReasoningEffort(requested === "off" ? "none" : requested).pipe(
      Effect.mapError((cause) =>
        new LlmError({ message: `Unsupported DeepSeek reasoning effort: ${requested}`, cause })
      )
    )
    const config = { store: false, reasoningModel: false, reasoning: { effort } }
    // The SDK shallow-merges Config after the runtime fingerprints the selected model and effort.
    const overrides = yield* Effect.serviceOption(OpenAiLanguageModel.Config)
    const effective = { model, ...config, ...Option.getOrUndefined(overrides) }
    if (effective.model !== model) {
      return yield* new LlmError({ message: "DeepSeek override conflicts with model" })
    }
    if (effective.reasoning?.effort !== effort) {
      return yield* new LlmError({ message: "DeepSeek override conflicts with reasoning.effort" })
    }
    return yield* OpenAiLanguageModel.make({ model, config }).pipe(
      Effect.provideService(OpenAiClient.OpenAiClient, client)
    )
  })
  return { model, provider }
})
