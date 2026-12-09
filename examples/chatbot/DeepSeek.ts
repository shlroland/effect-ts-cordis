import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { LlmError, type LlmProvider } from "@etsc/agent-runtime"
import { Config, Effect, Schema } from "effect"
import { FetchHttpClient } from "effect/http"

const decodeReasoningEffort = Schema.decodeUnknownEffect(Schema.Literals(["none", "low", "high", "max"]))

export const deepSeek = Effect.gen(function*() {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))
  const provider: LlmProvider = (model, options) => {
    const requested = options?.reasoningEffort ?? "none"
    return decodeReasoningEffort(requested === "off" ? "none" : requested).pipe(
      Effect.mapError((cause) =>
        new LlmError({ message: `Unsupported DeepSeek reasoning effort: ${requested}`, cause })
      ),
      Effect.flatMap((effort) =>
        OpenAiLanguageModel.make({
          model,
          config: { store: false, reasoningModel: false, reasoning: { effort } }
        }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
      )
    )
  }
  return { model, provider }
})
