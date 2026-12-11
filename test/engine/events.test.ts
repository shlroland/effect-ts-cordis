import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Option, Ref, Scope } from "effect"
import * as Events from "../../packages/core/src/engine/Events.ts"

interface AppEvents {
  readonly ready: {
    readonly payload: { readonly ok: boolean }
    readonly error: unknown
  }
  readonly tick: {
    readonly payload: undefined
    readonly error: unknown
  }
  /** Waterfall demo: payload in; success value still flows via inner/next. */
  readonly transform: {
    readonly payload: string
    readonly error: unknown
  }
}

describe("Events", () => {
  test("serial skips a queued listener after its scope closes", () => {
    Effect.runSync(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const scope = yield* Scope.make()
      const hits = yield* Ref.make(0)
      yield* ev.on("tick", () => Scope.close(scope, Exit.void))
      yield* ev.on("tick", () => Ref.update(hits, (n) => n + 1)).pipe(Effect.provideService(Scope.Scope, scope))

      yield* ev.serial("tick", undefined)
      expect(yield* Ref.get(hits)).toBe(0)
    })))
  })

  test("executing the same continuation twice cannot bypass a veto", () => {
    Effect.runSync(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const innerHits = yield* Ref.make(0)
      yield* ev.on("transform", (_, next) => {
        const downstream = next!()
        return Effect.andThen(downstream, downstream)
      })
      yield* ev.on("transform", () => Effect.succeed("blocked"))
      const exit = yield* Effect.exit(ev.waterfall("transform", "x", () => Ref.update(innerHits, (n) => n + 1)))

      expect(exit._tag).toBe("Failure")
      expect(yield* Ref.get(innerHits)).toBe(0)
    })))
  })

  test("on + emit delivers payload", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const events = yield* Events.make()

      yield* Effect.scoped(
        Effect.gen(function*() {
          const ev = yield* Events.as<AppEvents>()
          const got = yield* Deferred.make<Events.EventPayload<AppEvents, "ready">>()

          yield* ev.on("ready", (payload) => Deferred.succeed(got, payload))
          yield* ev.emit("ready", { ok: true })

          expect(yield* Deferred.await(got)).toEqual({ ok: true })
        }).pipe(Effect.provideService(Events.Events, events))
      )
    }))
  })

  test("emit with no listeners is a noop", async () => {
    await Effect.runPromise(Effect.gen(function*() {
      const events = yield* Events.make<Events.OpenEventsMap>()
      yield* Effect.gen(function*() {
        const ev = yield* Events.as<Events.OpenEventsMap>()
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
          const ev = yield* Events.as<AppEvents>()
          yield* ev.on("tick", () => Ref.update(hits, (n) => n + 1))
        }).pipe(Effect.provideService(Events.Events, events))
      )

      yield* Effect.gen(function*() {
        const ev = yield* Events.as<AppEvents>()
        yield* ev.emit("tick", undefined)
      }).pipe(Effect.provideService(Events.Events, events))

      yield* Effect.yieldNow
      expect(yield* Ref.get(hits)).toBe(0)
    }))
  })

  test("make<AppEvents> locks names without Context", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const got = yield* Deferred.make<Events.EventPayload<AppEvents, "ready">>()
      yield* ev.on("ready", (payload) => Deferred.succeed(got, payload))
      yield* ev.emit("ready", { ok: true })
      expect(yield* Deferred.await(got)).toEqual({ ok: true })
    })))
  })

  test("parallel waits for all listeners", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const hits = yield* Ref.make(0)

      yield* ev.on(
        "ready",
        () => Ref.update(hits, (n) => n + 1).pipe(Effect.delay("20 millis"))
      )
      yield* ev.on(
        "ready",
        () => Ref.update(hits, (n) => n + 1).pipe(Effect.delay("20 millis"))
      )

      yield* ev.parallel("ready", { ok: true })
      expect(yield* Ref.get(hits)).toBe(2)
    })))
  })

  test("parallel fails when a listener fails", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()

      yield* ev.on("ready", () => Effect.void)
      yield* ev.on("ready", () => Effect.fail("boom"))

      const exit = yield* Effect.exit(ev.parallel("ready", { ok: true }))
      expect(exit._tag).toBe("Failure")
    })))
  })

  test("serial runs listeners in registration order", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const order = yield* Ref.make<Array<string>>([])

      yield* ev.on("ready", () => Ref.update(order, (xs) => [...xs, "a"]))
      yield* ev.on("ready", () => Ref.update(order, (xs) => [...xs, "b"]))

      yield* ev.serial("ready", { ok: true })
      expect(yield* Ref.get(order)).toEqual(["a", "b"])
    })))
  })

  test("bail returns first bailed value and skips later listeners", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const hits = yield* Ref.make(0)

      yield* ev.on("ready", () => Effect.succeed(undefined))
      yield* ev.on("ready", () => Effect.succeed("winner"))
      yield* ev.on(
        "ready",
        () => Ref.update(hits, (n) => n + 1).pipe(Effect.as("too-late"))
      )

      const result = yield* ev.bail("ready", { ok: true })
      expect(Option.getOrNull(result)).toBe("winner")
      expect(yield* Ref.get(hits)).toBe(0)
    })))
  })

  test("bail returns none when every listener is non-bail", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()

      yield* ev.on("ready", () => Effect.succeed(undefined))
      yield* ev.on("ready", () => Effect.succeed(false))
      yield* ev.on("ready", () => Effect.succeed(null))

      const result = yield* ev.bail("ready", { ok: true })
      expect(Option.isNone(result)).toBe(true)
    })))
  })

  test("waterfall reaches inner when listeners call next", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()

      yield* ev.on("transform", (_payload, next) => next!())
      yield* ev.on("transform", (_payload, next) => next!())

      const result = yield* ev.waterfall(
        "transform",
        "hello",
        () => Effect.succeed("done")
      )
      expect(result).toBe("done")
    })))
  })

  test("waterfall can transform the downstream value", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()

      yield* ev.on(
        "transform",
        (_payload, next) => next!().pipe(Effect.map((s) => String(s).toUpperCase()))
      )

      const result = yield* ev.waterfall(
        "transform",
        "hi",
        () => Effect.succeed("hi")
      )
      expect(result).toBe("HI")
    })))
  })

  test("waterfall skips inner when next is not called", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()
      const innerHits = yield* Ref.make(0)

      yield* ev.on("transform", () => Effect.succeed("blocked"))

      const result = yield* ev.waterfall(
        "transform",
        "hello",
        () => Ref.update(innerHits, (n) => n + 1).pipe(Effect.as("inner"))
      )
      expect(result).toBe("blocked")
      expect(yield* Ref.get(innerHits)).toBe(0)
    })))
  })

  test("waterfall dies when next is called twice", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ev = yield* Events.make<AppEvents>()

      yield* ev.on("transform", (_payload, next) =>
        Effect.gen(function*() {
          yield* next!()
          return yield* next!()
        }))

      const exit = yield* Effect.exit(
        ev.waterfall("transform", "x", () => Effect.succeed("ok"))
      )
      expect(exit._tag).toBe("Failure")
    })))
  })
})
