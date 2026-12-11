import { Deferred, Effect, Exit, Schema } from "effect"

export class InstanceDisposed extends Schema.TaggedError<InstanceDisposed>()("InstanceDisposed", {
  name: Schema.String
}) {}

interface Request {
  readonly prepare: () => void
  readonly completed: Deferred.Deferred<void, unknown>
}

const settle = (requests: ReadonlyArray<Request>, exit: Effect.Effect<void, unknown>) => {
  for (const request of requests) Deferred.doneUnsafe(request.completed, exit)
}

export const makeReload = (name: string) => {
  const queued: Array<Request> = []
  // Requests whose load was skipped or superseded. They settle with the latest load.
  let carried: Array<Request> = []
  let wake = Deferred.makeUnsafe<void>()
  let disposed = false
  let running: Request | undefined

  const enqueue = (prepare: () => void): Deferred.Deferred<void, unknown> => {
    const completed = Deferred.makeUnsafe<void, unknown>()
    if (disposed) {
      Deferred.doneUnsafe(completed, Effect.fail(new InstanceDisposed({ name })))
      return completed
    }
    queued.push({ prepare, completed })
    Deferred.doneUnsafe(wake, Effect.void)
    return completed
  }

  return {
    get pending() {
      return (queued.at(-1) ?? running ?? carried.at(-1))?.completed
    },
    /** A newer update is waiting, so the load now running is no longer the target. */
    get hasQueued() {
      return queued.length > 0
    },
    /** Queue a reload before the caller continues, so `inertia` is visible immediately. */
    enqueue,
    request: (prepare: () => void): Effect.Effect<void, unknown> =>
      Effect.sync(() => Deferred.await(enqueue(prepare))).pipe(Effect.flatten),
    wait: Effect.suspend(() => Deferred.await(wake)),
    begin: Effect.sync(() => {
      if (queued.length === 0) {
        wake = Deferred.makeUnsafe<void>()
        return
      }
      const latest = queued.at(-1)!
      if (running !== undefined) carried.push(running)
      carried.push(...queued.slice(0, -1))
      queued.length = 0
      wake = Deferred.makeUnsafe<void>()
      running = latest
      latest.prepare()
    }),
    /**
     * Park the in-flight request so it settles with a newer update.
     * A plain call, not an Effect: yielding one here stalled the supervise fiber.
     */
    carry: () => {
      if (running === undefined) return
      carried.push(running)
      running = undefined
    },
    complete: (exit: Exit.Exit<void, unknown>) =>
      Effect.sync(() => {
        if (queued.length > 0 && Exit.isSuccess(exit)) {
          if (running !== undefined) carried.push(running)
          running = undefined
          return
        }
        const requests = running === undefined ? carried : [...carried, running]
        carried = []
        running = undefined
        settle(requests, exit)
      }),
    close: Effect.sync(() => {
      disposed = true
      const error = Effect.fail(new InstanceDisposed({ name }))
      settle(running === undefined ? [...carried, ...queued] : [...carried, running, ...queued], error)
      running = undefined
      carried = []
      queued.length = 0
    })
  }
}
