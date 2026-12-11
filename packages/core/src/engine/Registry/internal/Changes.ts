import { Context, Effect, Layer, PubSub, Stream } from "effect"

export interface Changes {
  readonly changes: Stream.Stream<number>
  readonly currentRevision: () => number
  readonly notify: () => Effect.Effect<void>
}

export const Changes: Context.Service<Changes, Changes> = Context.Service(
  "effect-ts-cordis/Registry/Changes"
)

export const make: Effect.Effect<Changes> = Effect.gen(function*() {
  const revisions = yield* PubSub.unbounded<number>({ replay: 1 })
  let revision = 0
  yield* PubSub.publish(revisions, revision)

  const notify = () =>
    Effect.sync(() => {
      revision += 1
      PubSub.publishUnsafe(revisions, revision)
    })

  return {
    changes: Stream.fromPubSub(revisions),
    currentRevision: () => revision,
    notify
  }
})

export const layer: Layer.Layer<Changes> = Layer.effect(Changes, make)
