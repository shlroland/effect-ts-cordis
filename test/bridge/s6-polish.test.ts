/**
 * S6 polish: effect generators, facade isolate, internal/get|set, traceable.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service } from "../../packages/core/src/bridge/Service.ts"
import * as EngineContext from "../../packages/core/src/engine/EngineContext.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"

class RealmProbe extends Service {
  static override readonly provide = "probe"

  realmOf(name: string) {
    return EngineContext.realmFor(this.ctx.engineContext, name)
  }
}

describe("S6 polish — effect generators", () => {
  test("sync generator yields multiple disposers (LIFO cleanup)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const seq: Array<number> = []
      ctx.effect(function*() {
        yield () => {
          seq.push(1)
        }
        yield () => {
          seq.push(2)
        }
        yield () => {
          seq.push(3)
        }
      })

      yield* Instance.dispose(ctx.fiber)
      expect(seq).toEqual([3, 2, 1])
    })))
  })

  test("async generator yields disposers", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      const dispose = ctx.effect(async function*() {
        await Effect.runPromise(Effect.sleep("5 millis"))
        yield () => {
          cleaned += 1
        }
        yield async () => {
          await Effect.runPromise(Effect.sleep("5 millis"))
          cleaned += 1
        }
      })

      yield* Effect.sleep("30 millis")
      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect(cleaned).toBe(2)
    })))
  })
})

describe("S6 polish — facade isolate / intercept", () => {
  test("isolate shadows realm for provide/get", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const label = Symbol("db-room")
      const a = ctx.isolate("database", label)
      const b = ctx.isolate("database", label)
      const c = ctx.isolate("database")

      a.provide("database", { room: "ab" })
      expect((b as any).database.room).toBe("ab")
      expect((c as any).database).toBeUndefined()
      expect((ctx as any).database).toBeUndefined()
    })))
  })

  test("intercept appends fragments visible via EngineContext.resolveConfig", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const child = ctx.intercept("bot", { prefix: "!" }).intercept("bot", { cool: true })
      expect(EngineContext.resolveConfig(child.engineContext, "bot")).toEqual({
        prefix: "!",
        cool: true
      })
      expect(EngineContext.resolveConfig(ctx.engineContext, "bot")).toEqual({})
    })))
  })
})

describe("S6 polish — internal/get|set", () => {
  test("waterfall internal/get can rewrite resolved value", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.provide("foo", { n: 1 })
      ctx.on("internal/get", (_c, name, _err, next) => {
        if (name === "foo") {
          return { n: 99 }
        }
        return next()
      })
      expect((ctx as any).foo.n).toBe(99)
    })))
  })

  test("Proxy set goes through internal/set after provide", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let seen: unknown
      ctx.on("internal/set", (_c, name, value, _err, next) => {
        if (name === "bar") {
          seen = value
        }
        return next()
      })
      // Cordis: assignment only updates an already-provided slot.
      ctx.provide("bar")
      ;(ctx as any).bar = { ok: true }
      expect(seen).toEqual({ ok: true })
      expect((ctx as any).bar.ok).toBe(true)
    })))
  })
})

describe("S6 polish — traceable", () => {
  test("service.ctx follows use-site isolate", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const rootProbe = new RealmProbe(ctx)
      expect(rootProbe).toBeInstanceOf(RealmProbe)

      const room = Symbol("probe-room")
      const isolated = ctx.isolate("database", room)
      const probe = (isolated as any).probe as RealmProbe
      expect(probe).toBeInstanceOf(RealmProbe)
      expect(probe.realmOf("database")).toBe(room)
      expect((ctx as any).probe.realmOf("database")).not.toBe(room)
    })))
  })
})
