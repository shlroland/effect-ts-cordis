import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Scheduler } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

test("interrupting a graph mount releases its started plugins before the caller's scope closes", async () => {
  let cleanups = 0
  let lastStarted = false
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const started = yield* Deferred.make<Instance.Instance>()
    const first = Plugin.gen(function*() {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          cleanups++
        })
      )
      yield* Deferred.succeed(started, yield* Instance.Current)
    })
    const rest = Array.from({ length: 30 }, () => Plugin.gen(function*() {}))
    const last = Plugin.gen(function*() {
      lastStarted = true
    })
    const launch = yield* App.launch(Plugin.mergeAll(first, ...rest, last)).pipe(
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 6),
      Effect.forkChild
    )

    const child = yield* Deferred.await(started)
    yield* Fiber.interrupt(launch)
    expect(yield* child.status).toBe("Disposed")
    expect(cleanups).toBe(1)
    expect(lastStarted).toBe(false)
  })))
  expect(cleanups).toBe(1)
})
