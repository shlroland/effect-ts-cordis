import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { LlmError, type LlmProvider } from "@etsc/agent-runtime"
import { Config, Effect, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"

const decodeReasoningEffort = Schema.decodeUnknownEffect(Schema.Literals(["none", "low", "high", "max"]))

const ModelName = Schema.Trimmed.check(Schema.isNonEmpty())
const ApiKey = Schema.Redacted(Schema.String.check(Schema.isPattern(/^[!-~]+$/)))
const BaseUrl = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username && !url.password && !url.href.includes("?") && !url.href.includes("#")
  )
)

class DeepSeekConfigError extends Schema.TaggedError<DeepSeekConfigError>()("DeepSeekConfigError", {
  field: Schema.String,
  message: Schema.String
}) {}

const invalid = (field: string, reason: string) => () =>
  new DeepSeekConfigError({ field, message: `${field} ${reason}` })

const deepSeekConfig = Effect.gen(function*() {
  const model = yield* Config.schema(ModelName, "DEEPSEEK_MODEL").pipe(
    Config.withDefault("deepseek-flash"),
    Effect.mapError(invalid("DEEPSEEK_MODEL", "must be nonempty without surrounding whitespace"))
  )
  const apiKey = yield* Config.schema(ApiKey, "DEEPSEEK_API_KEY").pipe(
    Effect.mapError(
      invalid("DEEPSEEK_API_KEY", "is required and must contain only visible ASCII characters without spaces")
    )
  )
  const apiUrl = yield* Config.schema(BaseUrl, "DEEPSEEK_BASE_URL").pipe(
    Config.withDefault(new URL("https://api.deepseek.com")),
    Effect.mapError(invalid("DEEPSEEK_BASE_URL", "must be an HTTP(S) URL without credentials, query or fragment"))
  )
  return { model, apiKey, apiUrl }
})

const makeProvider = (client: OpenAiClient.Service): LlmProvider =>
  Effect.fnUntraced(function*(model, options) {
    const requested = options?.reasoningEffort ?? "none"
    const effort = yield* decodeReasoningEffort(requested === "off" ? "none" : requested).pipe(
      Effect.mapError((cause) =>
        new LlmError({ message: `Unsupported DeepSeek reasoning effort: ${requested}`, cause })
      )
    )
    const maxOutputTokens = options?.maxOutputTokens
    const config = {
      store: false,
      reasoningModel: false,
      reasoning: { effort },
      ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens })
    }
    // The SDK shallow-merges Config when it builds the request.
    const overrides = yield* Effect.serviceOption(OpenAiLanguageModel.Config)
    const effective = { model, ...config, ...Option.getOrUndefined(overrides) }
    if (effective.model !== model) {
      return yield* new LlmError({ message: "DeepSeek override conflicts with model" })
    }
    if (effective.reasoning?.effort !== effort) {
      return yield* new LlmError({ message: "DeepSeek override conflicts with reasoning.effort" })
    }
    if (maxOutputTokens !== undefined && effective.max_output_tokens !== maxOutputTokens) {
      return yield* new LlmError({ message: "DeepSeek override conflicts with max_output_tokens" })
    }
    return yield* OpenAiLanguageModel.make({ model, config }).pipe(
      Effect.provideService(OpenAiClient.OpenAiClient, client)
    )
  })

export const deepSeek = Effect.gen(function*() {
  const { model, apiKey, apiUrl } = yield* deepSeekConfig
  const client = yield* OpenAiClient.make({ apiKey, apiUrl: apiUrl.href }).pipe(Effect.provide(FetchHttpClient.layer))
  return { model, provider: makeProvider(client) }
})
