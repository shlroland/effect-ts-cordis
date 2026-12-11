/**
 * Cordis ctx.effect V1 — disposer on fiber.scope / plugin activeScope.
 */
import { describe, expect, mock, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service } from "../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

const probeCleanup = { cleaned: false }

class EffectProbe extends Service {
  static override readonly provide = "probe"
  static inject = ["database"]

  constructor(ctx: Context.Context) {
    super(ctx, "probe")
    ctx.effect(() => () => {
      probeCleanup.cleaned = true
    })
  }
}

const Database = Plugin.service("database")<{ readonly ok: true }>()
const DatabaseLive = Plugin.effect(Database, function*() {
  return { ok: true as const }
})

describe("ctx.effect (V1)", () => {
  test("fiber dispose runs disposer", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      ctx.effect(() => () => {
        cleaned += 1
      })

      expect(cleaned).toBe(0)
      yield* Instance.dispose(ctx.fiber)
      expect(cleaned).toBe(1)
    })))
  })

  test("manual disposer is idempotent with Scope close", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      const dispose = ctx.effect(() => () => {
        cleaned += 1
      })

      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect(cleaned).toBe(1)

      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect(cleaned).toBe(1)

      yield* Instance.dispose(ctx.fiber)
      expect(cleaned).toBe(1)
    })))
  })

  test("async disposer is awaited", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      const dispose = ctx.effect(() => async () => {
        await Effect.runPromise(Effect.sleep("5 millis"))
        cleaned += 1
      })

      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect(cleaned).toBe(1)
    })))
  })

  test("owning Scope waits for an async disposer that was started manually", async () => {
    const scope = Effect.runSync(Scope.make())
    const ctx = Effect.runSync(Context.make.pipe(Effect.provideService(Scope.Scope, scope)))
    const released = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let calls = 0
    let unloaded = false
    let dispose: () => void | PromiseLike<void> = () => {}
    const plugin = ctx.plugin((ctx) => {
      ctx.provide("probe", true)
      dispose = ctx.effect(() => async () => {
        calls++
        started.resolve()
        await released.promise
      })
    })
    try {
      await plugin.await()
      const manual = dispose()
      await started.promise
      const unloading = plugin.dispose().then(() => {
        unloaded = true
      })
      await Bun.sleep(0)
      expect(unloaded).toBe(false)
      released.resolve()
      await Promise.all([manual, unloading])
      expect(calls).toBe(1)
      expect(ctx.get("probe")).toBeUndefined()
    } finally {
      released.resolve()
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  })

  test("Promise-returning execute collects disposer", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      const dispose = ctx.effect(async () => {
        await Effect.runPromise(Effect.sleep("5 millis"))
        return () => {
          cleaned += 1
        }
      })

      yield* Effect.sleep("20 millis")
      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect(cleaned).toBe(1)
    })))
  })

  test("inactive fiber rejects effect", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      yield* Instance.dispose(ctx.fiber)
      expect(() => ctx.effect(() => () => undefined)).toThrow(
        "cannot create effect on inactive context"
      )
    })))
  })

  test("class plugin effect cleans up on deps-lost unload (activeScope)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      probeCleanup.cleaned = false
      const launched = yield* App.launch(DatabaseLive, { name: "app" })
      const ctx = yield* Context.from(launched)

      const mount = yield* Effect.promise(() => ctx.plugin(EffectProbe))
      const node = mount
      expect((ctx as any).probe).toBeInstanceOf(EffectProbe)
      expect(probeCleanup.cleaned).toBe(false)

      yield* ctx.serviceRegistry.unregister(Database)

      yield* Effect.gen(function*() {
        while ((yield* node.status) !== "Pending") {
          if ((yield* node.status) === "Failed") {
            return yield* Effect.die("probe Failed during unload")
          }
          yield* Effect.sleep("5 millis")
        }
      }).pipe(Effect.timeout("2 seconds"), Effect.orDie)

      expect(probeCleanup.cleaned).toBe(true)
      expect((ctx as any).probe).toBeUndefined()
    })))
  })

  test("invalid effect body throws", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      expect(() => ctx.effect(() => 1 as any)).toThrow("Invalid effect")
    })))
  })

  test("failed setup tears down already collected disposers (LIFO)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const seq: Array<number> = []
      expect(() =>
        ctx.effect(function*() {
          yield () => {
            seq.push(1)
          }
          yield () => {
            seq.push(2)
          }
          throw new Error("boom")
        })
      ).toThrow("boom")
      expect(seq).toEqual([2, 1])
    })))
  })

  test("scope close still runs earlier disposers when a later one throws", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const logged = mock(() => undefined)
      ctx.logger.error = logged
      const ran: Array<string> = []
      const wrapper = ctx.effect(function*() {
        yield () => {
          ran.push("A")
        }
        yield () => {
          ran.push("B")
          throw new Error("B failed")
        }
      })

      const exit = yield* Effect.exit(Scope.close(ctx.fiber.scope, Exit.void))
      expect(ran).toEqual(["B", "A"])
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(logged.mock.calls).toHaveLength(1)
      yield* Effect.promise(() => Promise.resolve(wrapper()))
      expect(ran).toEqual(["B", "A"])
    })))
  })

  test("scope close still runs earlier disposers when a later one rejects", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const logged = mock(() => undefined)
      ctx.logger.error = logged
      const ran: Array<string> = []
      const wrapper = ctx.effect(function*() {
        yield () => {
          ran.push("A")
        }
        yield () => {
          ran.push("B")
          return Promise.reject(new Error("B failed"))
        }
      })

      const exit = yield* Effect.exit(Scope.close(ctx.fiber.scope, Exit.void))
      expect(ran).toEqual(["B", "A"])
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(logged.mock.calls).toHaveLength(1)
      yield* Effect.promise(() => Promise.resolve(wrapper()))
      expect(ran).toEqual(["B", "A"])
    })))
  })
})
