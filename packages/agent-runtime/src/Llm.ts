import { Plugin } from "@etsc/core"
import { Effect, Result, Schema, type Scope, Stream } from "effect"
import { AiError, type LanguageModel, type Prompt, type Response, Tool, Toolkit } from "effect/ai"
import * as Model from "./Model.ts"
import type * as Provider from "./Provider.ts"
import type { ToolDefinition } from "./Tools.ts"

export const ModelLimitReason = Schema.Literals(["output-limit", "context-overflow"])

export class LlmError extends Schema.TaggedError<LlmError>()("LlmError", {
  message: Schema.String,
  reason: Schema.optionalKey(ModelLimitReason),
  cause: Schema.optionalKey(Schema.Defect())
}) {}

const ContextOverflowCode = Schema.Literal("context_length_exceeded")
const hasContextOverflowCode = Schema.is(Schema.Struct({ code: ContextOverflowCode }))
const hasContextOverflowMetadata = Schema.is(Schema.Struct({ errorCode: ContextOverflowCode }))
const hasMessage = Schema.is(Schema.Struct({ message: Schema.String }))
const isOutputLimit = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))

function normalizeLlmError(error: unknown, fallback = "Model request failed"): LlmError {
  if (error instanceof LlmError) return error
  const overflow = hasContextOverflowCode(error) || (
    AiError.isAiError(error) && error.reason._tag === "InvalidRequestError" &&
    Object.values(error.reason.metadata).some(hasContextOverflowMetadata)
  )
  return new LlmError({
    message: hasMessage(error) ? error.message : fallback,
    ...(overflow ? { reason: "context-overflow" } : {}),
    cause: error
  })
}

function streamFinishError(reason: Response.FinishReason): LlmError | undefined {
  switch (reason) {
    case "length":
    case "error":
    case "content-filter":
    case "pause":
      return new LlmError({
        message: `Model stopped with finish reason: ${reason}`,
        ...(reason === "length" ? { reason: "output-limit" } : {})
      })
  }
}

export interface LlmRequest {
  readonly model: Model.Ref
  /** When set, only dispatch through the registration that supplied this snapshot. */
  readonly expectedCatalog?: Model.Catalog
  readonly prompt: Prompt.RawInput
  readonly tools?: ReadonlyArray<ToolDefinition>
  /** Maximum generated tokens for this request, if supported by the provider. */
  readonly maxOutputTokens?: number
}

export type LlmProvider = (
  model: Model.Id,
  options?: Pick<Model.Ref, "reasoningEffort"> & Pick<LlmRequest, "maxOutputTokens">
) => Effect.Effect<LanguageModel.LanguageModel, LlmError | AiError.AiError>

function requestOptions(request: LlmRequest) {
  const toolkit = Toolkit.make(
    ...(request.tools ?? []).map(({ description, inputSchema, name }) =>
      Tool.dynamic(name, { description, parameters: inputSchema })
    )
  )
  return {
    prompt: request.prompt,
    toolkit,
    disableToolCallResolution: true,
    toolCallValidation: "deferred"
  } as const
}

const generate = (model: LanguageModel.LanguageModel, request: LlmRequest) =>
  model.generateText(requestOptions(request))
const stream = (model: LanguageModel.LanguageModel, request: LlmRequest) => model.streamText(requestOptions(request))

export type LlmResponse = Effect.Success<ReturnType<typeof generate>>

const decodeCatalog = Schema.decodeResult(Model.Catalog)

export const Llm = Plugin.service("@etsc/agent-runtime/Llm")<{
  readonly registerProvider: (
    id: Provider.Id,
    provider: LlmProvider,
    options?: { readonly models?: Model.Catalog; readonly supportsMaxOutputTokens?: boolean }
  ) => Effect.Effect<void, LlmError, Scope.Scope>
  /** Read the current registration's static catalog without invoking its provider. */
  readonly listModels: (id: Provider.Id, expected?: Model.Catalog) => Effect.Effect<Model.Catalog, LlmError>
  readonly generate: (request: LlmRequest) => Effect.Effect<LlmResponse, LlmError>
  readonly stream: (
    request: LlmRequest
  ) => Stream.Stream<Exclude<Stream.Success<ReturnType<typeof stream>>, Response.ErrorPart>, LlmError>
}>()

export const llmPlugin = () =>
  Plugin.effect(Llm, function*() {
    const providers = new Map<Provider.Id, {
      readonly provider: LlmProvider
      readonly models: Model.Catalog
      readonly supportsMaxOutputTokens: boolean
    }>()
    const lookup = Effect.fnUntraced(function*(id: Provider.Id, expected?: Model.Catalog) {
      const registration = providers.get(id)
      if (!registration) return yield* new LlmError({ message: `Unknown provider: ${id}` })
      if (expected !== undefined && registration.models !== expected) {
        return yield* new LlmError({ message: `Provider registration changed: ${id}` })
      }
      return registration
    })
    const resolveModel = Effect.fnUntraced(function*({ model, expectedCatalog, maxOutputTokens }: LlmRequest) {
      const { providerId, id, reasoningEffort } = model
      const { provider, models, supportsMaxOutputTokens } = yield* lookup(providerId, expectedCatalog)
      if (maxOutputTokens !== undefined) {
        if (!isOutputLimit(maxOutputTokens)) {
          return yield* new LlmError({ message: "maxOutputTokens must be a positive safe integer" })
        }
        const ceiling = models.find((entry) => entry.id === id)?.maxOutputTokens
        if (ceiling !== undefined && maxOutputTokens > ceiling) {
          return yield* new LlmError({
            message: `maxOutputTokens ${maxOutputTokens} exceeds the limit of ${ceiling} for ${providerId}/${id}`
          })
        }
        if (!supportsMaxOutputTokens) {
          return yield* new LlmError({ message: `Provider does not support maxOutputTokens: ${providerId}` })
        }
      }
      if (reasoningEffort === undefined && maxOutputTokens === undefined) return yield* provider(id)
      return yield* provider(id, {
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
      })
    })
    return {
      registerProvider: (id, provider, { models = [], supportsMaxOutputTokens = false } = {}) =>
        Effect.acquireRelease(
          Effect.suspend(() => {
            if (providers.has(id)) {
              return Effect.fail(new LlmError({ message: `Provider already registered: ${id}` }))
            }
            const catalog = decodeCatalog(models)
            if (Result.isFailure(catalog)) {
              return Effect.fail(
                new LlmError({
                  message: `Invalid model catalog for ${id}: ${catalog.failure.message}`,
                  cause: catalog.failure
                })
              )
            }
            for (const model of catalog.success) {
              if (model.reasoningEfforts) Object.freeze(model.reasoningEfforts)
              Object.freeze(model)
            }
            providers.set(id, { provider, models: Object.freeze(catalog.success), supportsMaxOutputTokens })
            return Effect.void
          }),
          () => Effect.sync(() => providers.delete(id))
        ),
      listModels: (id, expected) => Effect.map(lookup(id, expected), ({ models }) => models),
      generate: (request) =>
        resolveModel(request).pipe(
          Effect.flatMap((model) => generate(model, request)),
          Effect.mapError((error) => normalizeLlmError(error))
        ),
      stream: (request) =>
        Stream.unwrap(Effect.map(resolveModel(request), (model) => stream(model, request))).pipe(
          Stream.mapError((error) => normalizeLlmError(error)),
          Stream.mapEffect((part) => {
            if (part.type === "error") return normalizeLlmError(part.error, "Model stream reported an error")
            const failure = part.type === "finish" ? streamFinishError(part.reason) : undefined
            return failure ?? Effect.succeed(part)
          })
        )
    }
  })
