import { Deferred, Effect, type Exit, Schema } from "effect"

export class InstanceDisposed extends Schema.TaggedError<InstanceDisposed>()("InstanceDisposed", {
  name: Schema.String
}) {}

interface Request {
  readonly prepare: () => void
  readonly completed: Deferred.Deferred<void, unknown>
}

export const makeReload = (name: string) => {
  const queued: Array<Request> = []
  let wake = Deferred.makeUnsafe<void>()
  let disposed = false
  let running: Request | undefined

  return {
    get pending() {
      return (queued.at(-1) ?? running)?.completed
    },
    request: (prepare: () => void): Effect.Effect<void, unknown> =>
      Effect.suspend(() => {
        if (disposed) return Effect.fail(new InstanceDisposed({ name }))
        const completed = Deferred.makeUnsafe<void, unknown>()
        queued.push({ prepare, completed })
        Deferred.doneUnsafe(wake, Effect.void)
        return Deferred.await(completed)
      }),
    wait: Effect.suspend(() => Deferred.await(wake)),
    begin: Effect.sync(() => {
      running = queued.shift()
      if (queued.length === 0) wake = Deferred.makeUnsafe<void>()
      running?.prepare()
    }),
    complete: (exit: Exit.Exit<void, unknown>) =>
      Effect.sync(() => {
        if (running === undefined) return
        const request = running
        running = undefined
        Deferred.doneUnsafe(request.completed, exit)
      }),
    close: Effect.sync(() => {
      disposed = true
      const error = Effect.fail(new InstanceDisposed({ name }))
      if (running !== undefined) Deferred.doneUnsafe(running.completed, error)
      for (const request of queued) Deferred.doneUnsafe(request.completed, error)
      running = undefined
      queued.length = 0
    })
  }
}
