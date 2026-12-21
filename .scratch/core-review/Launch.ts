import { App, Events, Instance, Plugin } from "@etsc/core"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { check } from "./check.ts"

for (const mode of ["timeout", "failure", "interruption"] as const) {
  let closes = 0, calls = 0
  const observed = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const events = yield* Events.make()
    const bus = Events.typed<Events.OpenEventsMap>(events)
    const mounted = yield* Deferred.make<Instance.Instance>()
    const blocked = yield* Deferred.make<void>()
    const first = Plugin.gen(function*() {
      yield* bus.on("foo", () =>
        Effect.sync(() => {
          calls++
        }))
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          closes++
        })
      )
      yield* Deferred.succeed(mounted, yield* Instance.Current)
    })
    const last = Plugin.gen(function*() {
      const child = yield* Deferred.await(mounted)
      yield* child.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead)
      yield* Deferred.succeed(blocked, undefined)
      if (mode === "failure") return yield* Effect.fail("boom")
      yield* Effect.never
    })
    const launch = yield* App.launch(Plugin.merge(first, last), {
      events,
      within: mode === "timeout" ? "250 millis" : "5 seconds"
    }).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(blocked)
    if (mode === "interruption") {
      yield* Effect.sleep("10 millis")
      yield* Fiber.interrupt(launch)
    } else {
      const error = yield* Fiber.join(launch)
      if (error._tag !== (mode === "failure" ? "ChildFailed" : "LaunchTimeout")) throw error
    }
    yield* bus.serial("foo", 1)
    return [yield* (yield* Deferred.await(mounted)).status, calls, closes]
  })))
  check("A1/" + mode, ["Disposed", 0, 1, 1], [...observed, closes])
}
