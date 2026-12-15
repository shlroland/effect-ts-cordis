import type { LlmRequest } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { Prompt } from "effect/ai"

export interface TokenMeasurement {
  readonly source: "estimated"
  readonly measured: 0
  readonly estimated: number
  readonly total: number
}

export interface TokenMeterOptions {
  /** Applies to raw text and serialized requests. Defaults to the UTF-8 byte count. */
  readonly estimate?: (text: string) => number
}

export class TokenMeterError extends Schema.TaggedError<TokenMeterError>()("TokenMeterError", {
  message: Schema.String
}) {}

export const TokenMeter = Plugin.service("@etsc/token-meter/TokenMeter")<{
  readonly estimate: (text: string) => Effect.Effect<number, TokenMeterError>
  readonly measure: (request: LlmRequest) => Effect.Effect<TokenMeasurement, TokenMeterError>
}>()

const encoder = new TextEncoder()
const utf8Bytes = (text: string) => encoder.encode(text).length
const isEstimate = Schema.is(
  Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
)

export const tokenMeterPlugin = ({ estimate: count = utf8Bytes }: TokenMeterOptions = {}) =>
  Plugin.effect(TokenMeter, function*() {
    const estimate = Effect.fnUntraced(function*(text: string) {
      const value = yield* Effect.try({
        try: () => count(text),
        catch: () => new TokenMeterError({ message: "Token estimator failed" })
      })
      if (!isEstimate(value)) return yield* new TokenMeterError({ message: "Invalid token estimate" })
      return Math.ceil(value)
    })
    const measure = Effect.fnUntraced(
      function*(request: LlmRequest): Effect.fn.Return<TokenMeasurement, TokenMeterError> {
        const text = yield* Effect.try({
          try: () => JSON.stringify({ prompt: Prompt.make(request.prompt), tools: request.tools ?? [] }),
          catch: () => new TokenMeterError({ message: "Cannot serialize model request" })
        })
        const estimated = yield* estimate(text)
        return { source: "estimated", measured: 0, estimated, total: estimated }
      }
    )
    return { estimate, measure }
  })
