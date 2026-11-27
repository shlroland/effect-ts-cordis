/**
 * bridge Service — Cordis-shaped class provide (S6.6a).
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service, symbols } from "../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"

class Counter extends Service {
  static override readonly provide = "counter"

  n = 0

  inc() {
    this.n += 1
  }
}

class Named extends Service {}

describe("bridge Service", () => {
  test("static provide registers on ctx and exposes methods", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const counter = new Counter(ctx)

      // Proxy getTraceable wraps Services; unwrap via symbols.original.
      expect((ctx as any).counter[symbols.original]).toBe(counter)
      expect(counter.n).toBe(0)
      counter.inc()
      expect(counter.n).toBe(1)
      expect(counter.name).toBe("counter")
    })))
  })

  test("explicit name overrides static provide", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const bot = new Named(ctx, "bot")

      expect((ctx as any).bot[symbols.original]).toBe(bot)
      expect(bot.name).toBe("bot")
    })))
  })

  test("extend derives without re-provide", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const counter = new Counter(ctx)
      const child = (counter as any)[symbols.extend]({ label: "a" })

      expect(child.n).toBe(0)
      expect((child as any).label).toBe("a")
      expect((ctx as any).counter[symbols.original]).toBe(counter)
      expect((ctx as any).counter[symbols.original]).not.toBe(child)
    })))
  })

  test("fiber dispose unregisters the service", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const counter = new Counter(ctx)
      expect((ctx as any).counter[symbols.original]).toBe(counter)

      yield* Instance.dispose(ctx.fiber)
      expect((ctx as any).counter).toBeUndefined()
    })))
  })

  test("missing name throws", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      class Anon extends Service {}
      expect(() => new Anon(ctx)).toThrow(/Service name required/)
    })))
  })
})
