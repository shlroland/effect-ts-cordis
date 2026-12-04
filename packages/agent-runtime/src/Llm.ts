import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope, Stream } from "effect"
import { type AiError, type LanguageModel, type Prompt, Tool, Toolkit } from "effect/ai"
import type { ToolDefinition } from "./Tools.ts"

export class LlmError extends Schema.TaggedError<LlmError>()("LlmError", {
  message: Schema.String
}) {}

export interface LlmRequest {
  readonly provider: string
  readonly model: string
  readonly prompt: Prompt.RawInput
  readonly tools?: ReadonlyArray<ToolDefinition>
}

export type LlmProvider = (model: string) => Effect.Effect<LanguageModel.LanguageModel, LlmError | AiError.AiError>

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

export const Llm = Plugin.service<{
  readonly registerProvider: (name: string, provider: LlmProvider) => Effect.Effect<void, LlmError, Scope.Scope>
  readonly generate: (request: LlmRequest) => Effect.Effect<LlmResponse, LlmError | AiError.AiError>
  readonly stream: (
    request: LlmRequest
  ) => Stream.Stream<Stream.Success<ReturnType<typeof stream>>, LlmError | AiError.AiError>
}>("@etsc/agent-runtime/Llm")

export const llmPlugin = () =>
  Plugin.effect(Llm, function*() {
    const providers = new Map<string, LlmProvider>()
    const resolveModel = Effect.fnUntraced(function*(request: LlmRequest) {
      const provider = providers.get(request.provider)
      if (provider === undefined) return yield* new LlmError({ message: `Unknown provider: ${request.provider}` })
      return yield* provider(request.model)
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
      generate: (request) => Effect.flatMap(resolveModel(request), (model) => generate(model, request)),
      stream: (request) => Stream.unwrap(Effect.map(resolveModel(request), (model) => stream(model, request)))
    }
  })
