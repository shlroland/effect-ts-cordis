import { type LlmRequest, type PromptSources, requestPrefix, type UsageBaseline } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { Prompt } from "effect/ai"
import { fragments, type TokenBreakdown, type UsageItem } from "./Breakdown.ts"

export type { UsageBaseline } from "@etsc/agent-runtime"

export type TokenMeasurement =
  & (
    | { readonly source: "estimated"; readonly measured: 0 }
    | { readonly source: "hybrid"; readonly measured: number }
  )
  & {
    readonly estimated: number
    readonly total: number
  }

export type EstimateUnit = "bytes" | "tokens"

export interface TokenMeterOptions {
  /** Unit returned by a custom estimator. The built-in estimator returns approximate tokens. */
  readonly unit?: EstimateUnit
  /** Applies to raw text and serialized requests. Defaults to one token per four UTF-8 bytes, rounded up. */
  readonly estimate?: (text: string) => number
}

export class TokenMeterError extends Schema.TaggedError<TokenMeterError>()("TokenMeterError", {
  message: Schema.String
}) {}

export const TokenMeter = Plugin.service("@etsc/token-meter/TokenMeter")<{
  readonly unit: EstimateUnit
  readonly estimate: (text: string) => Effect.Effect<number, TokenMeterError>
  readonly breakdown: (
    request: LlmRequest,
    baseline?: UsageBaseline,
    sources?: PromptSources
  ) => Effect.Effect<TokenBreakdown, TokenMeterError>
  readonly measure: (request: LlmRequest, baseline?: UsageBaseline) => Effect.Effect<TokenMeasurement, TokenMeterError>
}>()

const encoder = new TextEncoder()
const estimateTokens = (text: string) => encoder.encode(text).length / 4
const isEstimate = Schema.is(
  Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
)

const matchedInput = Effect.fnUntraced(function*(request: LlmRequest, { segmentId, usage }: UsageBaseline) {
  const measured = usage.inputTokens.total
  if (segmentId !== usage.segmentId || measured === undefined || !Number.isSafeInteger(measured) || measured <= 0) {
    return
  }
  const prefix = yield* requestPrefix(request, usage.messageCount)
  if (prefix === undefined || prefix.digest !== usage.digest) return
  return { measured, messageCount: prefix.messageCount }
})

export const tokenMeterPlugin = ({ estimate: count = estimateTokens, unit = "tokens" }: TokenMeterOptions = {}) =>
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
      function*(request: LlmRequest, baseline?: UsageBaseline): Effect.fn.Return<TokenMeasurement, TokenMeterError> {
        const match = baseline && (yield* matchedInput(request, baseline))
        const { measured, text } = yield* Effect.try({
          try: () => {
            const prompt = Prompt.make(request.prompt)
            if (match) {
              const added = prompt.content.slice(match.messageCount)
              if (!added.some((message) => message.role === "system")) {
                // Only the new array elements and their separators extend the original JSON.
                const separator = match.messageCount > 0 && added.length > 0 ? "," : ""
                return { measured: match.measured, text: separator + JSON.stringify(added).slice(1, -1) }
              }
            }
            return { measured: 0, text: JSON.stringify({ prompt, tools: request.tools ?? [] }) }
          },
          catch: () => new TokenMeterError({ message: "Cannot serialize model request" })
        })
        const estimated = text === "" ? 0 : yield* estimate(text)
        if (measured === 0) return { source: "estimated", measured: 0, estimated, total: estimated }
        const total = measured + estimated
        if (!Number.isSafeInteger(total)) {
          return yield* new TokenMeterError({ message: "Token total exceeds safe range" })
        }
        return { source: "hybrid", measured, estimated, total }
      }
    )
    const breakdown = Effect.fnUntraced(
      function*(request: LlmRequest, baseline?: UsageBaseline, sources?: PromptSources) {
        const measurement = yield* measure(request, baseline)
        const hybrid = measurement.source === "hybrid"
        const fullEstimate = hybrid ? (yield* measure(request)).total : measurement.total
        const parts = yield* Effect.try({
          try: () => fragments(request, hybrid ? baseline?.usage.messageCount : undefined, sources),
          catch: () => new TokenMeterError({ message: "Cannot serialize model request" })
        })
        const items: Array<UsageItem> = []
        let sum = 0
        for (const { source, coverage, text } of parts) {
          const estimated = text === "" ? 0 : yield* estimate(text)
          sum += estimated
          if (!Number.isSafeInteger(sum)) {
            return yield* new TokenMeterError({ message: "Token breakdown exceeds safe range" })
          }
          items.push({ ...source, coverage, estimated })
        }
        return { measurement, fullEstimate, items, difference: fullEstimate - sum }
      }
    )
    return { unit: count === estimateTokens ? "tokens" : unit, estimate, measure, breakdown }
  })
