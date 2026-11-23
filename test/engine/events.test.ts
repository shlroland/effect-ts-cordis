import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Ref } from "effect"
import * as Events from "../../src/engine/Events.ts"

interface AppEvents {
  readonly ready: { readonly ok: boolean }
  readonly tick: undefined
}

describe("Events", () => {
  test("on + emit delivers payload", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const events = yield* Events.make()

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ev = Events.typed<AppEvents>(yield* Events.Events)
          const got = yield* Deferred.make<AppEvents["ready"]>()

          yield* ev.on("ready", (payload) => Deferred.succeed(got, payload))
          yield* ev.emit("ready", { ok: true })

          expect(yield* Deferred.await(got)).toEqual({ ok: true })
        }).pipe(Effect.provideService(Events.Events, events))
      )
    }))
  })

  test("emit with no listeners is a noop", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      // Open map: arbitrary names; widen for Context (tag is ambient EventMap)
      const events = yield* Events.make<Events.OpenEventsMap>()
      yield* Effect.gen(function*() {
        const ev = Events.typed<Events.OpenEventsMap>(yield* Events.Events)
        yield* ev.emit("nobody", 1)
      }).pipe(Effect.provideService(Events.Events, events as unknown as Events.Events))
    }))
  })

  test("closing scope unregisters the listener", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const events = yield* Events.make()
      const hits = yield* Ref.make(0)

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ev = Events.typed<AppEvents>(yield* Events.Events)
          yield* ev.on("tick", () => Ref.update(hits, (n) => n + 1))
        }).pipe(Effect.provideService(Events.Events, events))
      )

      yield* Effect.gen(function*() {
        const ev = Events.typed<AppEvents>(yield* Events.Events)
        yield* ev.emit("tick", undefined)
      }).pipe(Effect.provideService(Events.Events, events))

      yield* Effect.yieldNow
      expect(yield* Ref.get(hits)).toBe(0)
    }))
  })

  test("make<AppEvents> locks names without Context", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const got = yield* Deferred.make<AppEvents["ready"]>()
      yield* ev.on("ready", (payload) => Deferred.succeed(got, payload))
      yield* ev.emit("ready", { ok: true })
      expect(yield* Deferred.await(got)).toEqual({ ok: true })
    })))
  })
})
