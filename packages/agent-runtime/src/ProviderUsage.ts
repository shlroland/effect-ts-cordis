import { HistorySegmentId } from "@etsc/session-persistence"
import { Effect, Record, Schema } from "effect"
import { Prompt, type Response } from "effect/ai"
import { Digest } from "effect/crypto"
import type { LlmRequest } from "./Llm.ts"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const optionalCount = Schema.optionalKey(Count)
const isCount = Schema.is(Count)

export const ProviderUsage = Schema.Struct({
  segmentId: HistorySegmentId,
  messageCount: Count,
  digest: Schema.String,
  inputTokens: Schema.Struct({
    total: optionalCount,
    uncached: optionalCount,
    cacheRead: optionalCount,
    cacheWrite: optionalCount
  }),
  outputTokens: Schema.Struct({ total: optionalCount, text: optionalCount, reasoning: optionalCount })
})
export type ProviderUsage = typeof ProviderUsage.Type

const encoder = new TextEncoder()

/** Fingerprint the model-facing input, independent of when tool results reach the log. */
export const requestPrefix = (request: LlmRequest, count?: number) =>
  Effect.gen(function*() {
    const messages = Prompt.make(request.prompt).content
    const messageCount = count ?? messages.length
    if (!isCount(messageCount) || messageCount > messages.length) return
    // Preserve the field names and order hashed in existing session logs.
    const input = JSON.stringify({
      provider: request.model.providerId,
      model: request.model.id,
      reasoningEffort: request.model.reasoningEffort,
      tools: request.tools ?? [],
      messages: messages.slice(0, messageCount)
    })
    const digest = yield* Effect.provide(Digest.Digest, Digest.layerWebCrypto)
    const hash = yield* digest.digestHex(Digest.sha256, encoder.encode(input))
    return { messageCount, digest: hash }
  }).pipe(Effect.catchDefect(() => Effect.void))

const counts = (tokens: Record.ReadonlyRecord<string, number | undefined>) => Record.filter(tokens, isCount)

export function providerUsage(
  segmentId: HistorySegmentId,
  prefix: Pick<ProviderUsage, "messageCount" | "digest">,
  usage: Response.Usage
): ProviderUsage | undefined {
  const inputTokens = counts(usage.inputTokens)
  const outputTokens = counts(usage.outputTokens)
  if (Record.isEmptyReadonlyRecord(inputTokens) && Record.isEmptyReadonlyRecord(outputTokens)) return
  return { segmentId, ...prefix, inputTokens, outputTokens }
}
