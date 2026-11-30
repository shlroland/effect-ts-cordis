import { Effect } from "effect"

/**
 * Reads again until `done` holds, for at most 5 seconds. The watcher is asynchronous, so a fixed sleep is either too short
 * on a slow run or too long on a fast one. Polling returns as soon as the change lands.
 */
export const eventually = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
  Effect.gen(function*() {
    let value = yield* read
    for (let attempt = 0; attempt < 100 && !done(value); attempt++) {
      yield* Effect.sleep("50 millis")
      value = yield* read
    }
    return value
  })
