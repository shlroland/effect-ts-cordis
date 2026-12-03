import { Plugin } from "@etsc/core"
import { Effect, Schema, type Scope } from "effect"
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

function generate(model: LanguageModel.LanguageModel, request: LlmRequest) {
  const toolkit = Toolkit.make(
    ...(request.tools ?? []).map(({ description, inputSchema, name }) =>
      Tool.dynamic(name, { description, parameters: inputSchema })
    )
  )
  return model.generateText({
    prompt: request.prompt,
    toolkit,
    disableToolCallResolution: true,
    toolCallValidation: "deferred"
  })
}

export type LlmResponse = Effect.Success<ReturnType<typeof generate>>

export const Llm = Plugin.service<{
  readonly registerProvider: (name: string, provider: LlmProvider) => Effect.Effect<void, LlmError, Scope.Scope>
  readonly generate: (request: LlmRequest) => Effect.Effect<LlmResponse, LlmError | AiError.AiError>
}>("@etsc/agent-runtime/Llm")

export const llmPlugin = () =>
  Plugin.effect(Llm, function*() {
    const providers = new Map<string, LlmProvider>()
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
      generate: Effect.fnUntraced(function*(request: LlmRequest) {
        const provider = providers.get(request.provider)
        if (provider === undefined) return yield* new LlmError({ message: `Unknown provider: ${request.provider}` })
        const model = yield* provider(request.model)
        return yield* generate(model, request)
      })
    }
  })
