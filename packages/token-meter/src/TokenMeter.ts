import {
  type ContextBudget,
  type LlmRequest,
  type PromptSources,
  requestPrefix,
  type UsageBaseline
} from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import type { TokenBreakdown, UsageItem } from "./Breakdown.ts"
import { type Fragment, project } from "./Projection.ts"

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

export type EstimateUnit = ContextBudget.Unit

export interface TokenMeterOptions {
  /** Unit returned by a custom estimator. The built-in estimator returns approximate tokens. */
  readonly unit?: EstimateUnit
  /** Applies to raw text and projected request text. Defaults to one token per four UTF-8 bytes, rounded up. */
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
    const measurementUnit = count === estimateTokens ? "tokens" : unit
    const estimate = Effect.fnUntraced(function*(text: string) {
      const value = yield* Effect.try({
        try: () => count(text),
        catch: () => new TokenMeterError({ message: "Token estimator failed" })
      })
      if (!isEstimate(value)) return yield* new TokenMeterError({ message: "Invalid token estimate" })
      return Math.ceil(value)
    })
    const prepare = Effect.fnUntraced(function*(
      request: LlmRequest,
      baseline: UsageBaseline | undefined,
      includePrefix: boolean,
      sources?: PromptSources
    ) {
      const match = measurementUnit === "tokens" && baseline ? yield* matchedInput(request, baseline) : undefined
      return yield* Effect.try({
        try: () => project(request, match, includePrefix, sources),
        catch: () => new TokenMeterError({ message: "Cannot project model request" })
      })
    })
    const countParts = Effect.fnUntraced(function*(parts: ReadonlyArray<Fragment>) {
      const text = parts.map((part) => part.text).join("")
      return text === "" ? 0 : yield* estimate(text)
    })
    const calculate = Effect.fnUntraced(function*(
      { measured, fragments }: ReturnType<typeof project>
    ): Effect.fn.Return<TokenMeasurement, TokenMeterError> {
      const estimated = yield* countParts(fragments)
      if (measured === 0) return { source: "estimated", measured: 0, estimated, total: estimated }
      const total = measured + estimated
      if (!Number.isSafeInteger(total)) {
        return yield* new TokenMeterError({ message: "Token total exceeds safe range" })
      }
      return { source: "hybrid", measured, estimated, total }
    })
    const measure = Effect.fnUntraced(function*(request: LlmRequest, baseline?: UsageBaseline) {
      return yield* calculate(yield* prepare(request, baseline, false))
    })
    const breakdown = Effect.fnUntraced(
      function*(request: LlmRequest, baseline?: UsageBaseline, sources?: PromptSources) {
        const { measured, fragments: parts } = yield* prepare(request, baseline, true, sources)
        const measurement = yield* calculate({
          measured,
          fragments: measured ? parts.filter((part) => part.coverage === "added") : parts
        })
        const fullEstimate = measured ? yield* countParts(parts) : measurement.total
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
    return { unit: measurementUnit, estimate, measure, breakdown }
  })
