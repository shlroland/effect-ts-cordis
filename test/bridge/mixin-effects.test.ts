import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"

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
