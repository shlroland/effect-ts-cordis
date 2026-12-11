import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope, Stream } from "effect"
import { AiError, type LanguageModel, type Prompt, type Response, Tool, Toolkit } from "effect/ai"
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
  readonly provider: string
  readonly model: string
  /** Provider-defined effort for this request. Omit to use the provider's default. */
  readonly reasoningEffort?: string
  readonly prompt: Prompt.RawInput
  readonly tools?: ReadonlyArray<ToolDefinition>
}

export type LlmProvider = (
  model: string,
  options?: Pick<LlmRequest, "reasoningEffort">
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

export const Llm = Plugin.service("@etsc/agent-runtime/Llm")<{
  readonly registerProvider: (name: string, provider: LlmProvider) => Effect.Effect<void, LlmError, Scope.Scope>
  readonly generate: (request: LlmRequest) => Effect.Effect<LlmResponse, LlmError>
  readonly stream: (
    request: LlmRequest
  ) => Stream.Stream<Exclude<Stream.Success<ReturnType<typeof stream>>, Response.ErrorPart>, LlmError>
}>()

export const llmPlugin = () =>
  Plugin.effect(Llm, function*() {
    const providers = new Map<string, LlmProvider>()
    const resolveModel = Effect.fnUntraced(function*(request: LlmRequest) {
      const provider = providers.get(request.provider)
      if (provider === undefined) return yield* new LlmError({ message: `Unknown provider: ${request.provider}` })
      return yield* (request.reasoningEffort === undefined
        ? provider(request.model)
        : provider(request.model, { reasoningEffort: request.reasoningEffort }))
    })
    return {
      registerProvider: (name, provider) =>
        Effect.acquireRelease(
          Effect.suspend(() => {
            if (providers.has(name)) {
              return Effect.fail(new LlmError({ message: `Provider already registered: ${name}` }))
            }
            providers.set(name, provider)
            return Effect.void
          }),
          () => Effect.sync(() => providers.delete(name))
        ),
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
