import { Cause, Effect, Queue, Schema, type Scope, Stream } from "effect"

export class OverflowError extends Schema.TaggedError<OverflowError>()("@etsc/event/OverflowError", {
  capacity: Schema.Number
}) {}

export interface Publisher<A> {
  readonly publish: (event: A) => Effect.Effect<void>
}

export interface Subscription<A> {
  readonly events: Stream.Stream<A, OverflowError>
  /** Detect overflow during initialization without consuming any events. */
  readonly check: Effect.Effect<void, OverflowError>
}

export interface Subscriber<A> {
  readonly open: Effect.Effect<Subscription<A>, never, Scope.Scope>
  /** Registers immediately. Each subscription has one consumer and its own buffer. */
  readonly subscribe: Effect.Effect<Stream.Stream<A, OverflowError>, never, Scope.Scope>
}

export interface EventFeed<A> extends Publisher<A>, Subscriber<A> {
  /** Stop accepting events and let subscribers drain their buffers. */
  readonly close: Effect.Effect<void>
}

type Buffer<A> = Queue.Queue<A, OverflowError | Cause.Done>

export const make = Effect.fn("EventFeed.make")(function*<A>(
  { capacity }: { readonly capacity: number }
): Effect.fn.Return<EventFeed<A>, never, Scope.Scope> {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    return yield* Effect.die(new RangeError("EventFeed capacity must be a positive safe integer"))
  }
  const subscribers = new Map<Buffer<A>, { failure?: OverflowError }>()
  let closed = false
  const close = Effect.sync(() => {
    closed = true
    for (const queue of subscribers.keys()) Queue.endUnsafe(queue)
    subscribers.clear()
  })
  yield* Effect.addFinalizer(() => close)

  const open = Effect.gen(function*() {
    const status: { failure?: OverflowError } = {}
    const queue = yield* Effect.acquireRelease(
      Queue.bounded<A, OverflowError | Cause.Done>(capacity).pipe(
        Effect.tap((queue) =>
          Effect.sync(() => {
            if (closed) Queue.endUnsafe(queue)
            else subscribers.set(queue, status)
          })
        )
      ),
      (queue) =>
        Effect.sync(() => {
          subscribers.delete(queue)
          Queue.endUnsafe(queue)
          Queue.shutdownUnsafe(queue)
        })
    )
    return {
      events: Stream.fromQueue(queue),
      check: Effect.suspend(() => status.failure ? Effect.fail(status.failure) : Effect.void)
    }
  })
  const subscribe = Effect.map(open, (subscription) => subscription.events)

  const publish = (event: A) =>
    Effect.sync(() => {
      // One synchronous pass preserves the same order for all active subscribers.
      for (const [queue, status] of subscribers) {
        if (Queue.offerUnsafe(queue, event)) continue
        subscribers.delete(queue)
        status.failure = new OverflowError({ capacity })
        Queue.failCauseUnsafe(queue, Cause.fail(status.failure))
        Queue.shutdownUnsafe(queue)
      }
    })

  return { publish, open, subscribe, close }
})
