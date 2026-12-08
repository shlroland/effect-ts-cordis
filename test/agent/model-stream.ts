import { type Effect, Stream } from "effect"
import type { Response } from "effect/ai"

export function modelStream<E, R>(parts: Effect.Effect<ReadonlyArray<Response.StreamPartEncoded>, E, R>) {
  return Stream.fromEffect(parts).pipe(
    Stream.flattenIterable,
    Stream.concat(Stream.make({ type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }))
  )
}
