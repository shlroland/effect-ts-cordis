/**
 * S6 polish2 — ctx.mixin + fiber.getEffects().
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../src/bridge/Context.ts"
import * as Instance from "../../src/engine/Instance.ts"

describe("ctx.mixin", () => {
  test("projects service fields onto ctx", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.provide("foo", {
        bar: 1,
        greet(who: string) {
          return `hi ${who}`
        }
      })
      ctx.mixin("foo", ["bar", "greet"])

      expect((ctx as any).bar).toBe(1)
      expect((ctx as any).greet("x")).toBe("hi x")
    })))
  })

  test("record form renames keys", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.provide("foo", { bar: 2 })
      ctx.mixin("foo", { bar: "baz" })

      expect((ctx as any).baz).toBe(2)
      expect((ctx as any).bar).toBeUndefined()
    })))
  })

  test("mixin clears on dispose", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.provide("foo", { bar: 3 })
      const dispose = ctx.mixin("foo", ["bar"])
      expect((ctx as any).bar).toBe(3)

      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect((ctx as any).bar).toBeUndefined()
    })))
  })

  test("mixin survives isolate (shared mixin table)", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.provide("foo", { bar: 4 })
      ctx.mixin("foo", ["bar"])
      const child = ctx.isolate("other")
      expect((child as any).bar).toBe(4)
    })))
  })
})

describe("fiber.getEffects", () => {
  test("records labeled effect meta", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.effect(() => () => undefined, "test")

      const effects = (ctx.fiber as any).getEffects()
      expect(effects).toEqual([{ label: "test", children: [] }])
    })))
  })

  test("nests child effect meta when yielded", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      ctx.effect(function*() {
        yield ctx.effect(() => () => undefined, "child")
      }, "parent")

      const effects = (ctx.fiber as any).getEffects()
      expect(effects).toEqual([
        {
          label: "parent",
          children: [{ label: "child", children: [] }]
        }
      ])
    })))
  })

  test("manual dispose removes from getEffects", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const dispose = ctx.effect(() => () => undefined, "gone")
      expect((ctx.fiber as any).getEffects()).toHaveLength(1)

      yield* Effect.promise(() => Promise.resolve(dispose()))
      expect((ctx.fiber as any).getEffects()).toEqual([])
    })))
  })

  test("fiber dispose clears effects", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      let cleaned = 0
      ctx.effect(() => () => {
        cleaned += 1
      }, "root")
      expect((ctx.fiber as any).getEffects()).toHaveLength(1)

      yield* Instance.dispose(ctx.fiber)
      expect(cleaned).toBe(1)
      expect((ctx.fiber as any).getEffects()).toEqual([])
    })))
  })
})
