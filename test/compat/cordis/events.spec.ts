/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/events.spec.ts (subset)
 * Compat C1 — event modes, callback dispatch, and receiver filtering.
 */
import { describe, expect, mock, test } from "bun:test"
import { type Context, filter } from "../../../packages/core/src/bridge/Context.ts"
import { createRoot, destroyRoot } from "./harness.ts"
import { event } from "./utils.ts"

describe("Events", () => {
  test("ctx.on()", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      const dispose = root.on(event, callback)
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(2)
      dispose()
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(2)
    } finally {
      await destroyRoot(root)
    }
  })

  test("supports symbol event names across dispatch modes", async () => {
    const root = await createRoot()
    try {
      const name = Symbol("event")
      const callback = mock((value: number) => value)
      const dispose = root.on(name as any, callback)

      root.emit(name as any, 1)
      expect(root.bail(name as any, 2)).toBe(2)
      expect(await root.serial(name as any, 3)).toBe(3)
      await root.parallel(name as any, 4)
      expect(callback.mock.calls.map((call) => call[0])).toEqual([1, 2, 3, 4])

      dispose()
      root.emit(name as any, 5)
      expect(callback.mock.calls).toHaveLength(4)
    } finally {
      await destroyRoot(root)
    }
  })

  test("ctx.bail()", async () => {
    const root = await createRoot()
    try {
      root.on(event, () => undefined)
      root.on(event, (value: number) => value + 1)
      root.on(event, () => 100)
      expect(root.bail(event, 1)).toBe(2)
    } finally {
      await destroyRoot(root)
    }
  })

  test("ctx.waterfall()", async () => {
    const root = await createRoot()
    try {
      root.on("test/waterfall" as any, (value: number, next: () => number) => next() + 1)
      root.on("test/waterfall" as any, (value: number, next: () => number) => value * 2 + next())
      const result = root.waterfall("test/waterfall" as any, 10, () => 1)
      // Outer: next()+1 where next is second listener: 10*2+1 = 21, then +1 → 22
      expect(result).toBe(22)
    } finally {
      await destroyRoot(root)
    }
  })

  test("waterfall veto when next is not called", async () => {
    const root = await createRoot()
    try {
      root.on("test/waterfall" as any, () => 99)
      const result = root.waterfall("test/waterfall" as any, 10, () => 1)
      expect(result).toBe(99)
    } finally {
      await destroyRoot(root)
    }
  })

  test("events.dispatch returns ordered callbacks bound to the receiver", async () => {
    const root = await createRoot()
    try {
      const name = Symbol("dispatch")
      const scope = Symbol("scope")
      const scoped = root.extend({ [scope]: true })
      const receiver = { [filter]: (ctx: Context) => Reflect.get(ctx, scope) === true }
      const calls: Array<string> = []
      const first = function(this: unknown, value: string) {
        expect(this).toBe(receiver)
        calls.push(value)
        throw new Error("listener failed")
      }
      const excluded = mock(() => undefined)
      root.on(name, excluded)
      root.on(name, () => calls.push("global"), { global: true })
      scoped.on(name, first, { prepend: true })

      const args: Parameters<typeof root.events.dispatch>[1] = [receiver, name, "scoped"]
      const callbacks = root.events.dispatch("emit", args)
      expect([...args]).toEqual(["scoped"])
      expect(callbacks).toHaveLength(2)
      expect(calls).toEqual([])
      expect(() => callbacks[0]!(...args)).toThrow("listener failed")
      callbacks[1]!(...args)
      expect(calls).toEqual(["scoped", "global"])
      expect(excluded).not.toHaveBeenCalled()
    } finally {
      await destroyRoot(root)
    }
  })

  test("ctx.once()", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      const dispose = root.once(event, callback)
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
      dispose()
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("supports symbol event names with ctx.once()", async () => {
    const root = await createRoot()
    try {
      const name = Symbol("once")
      const callback = mock(() => undefined)
      root.once(name as any, callback)
      root.emit(name as any)
      root.emit(name as any)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("prototype property names / _hooks buckets — Cordis internals", () => undefined)

  test("filters derived contexts before consuming once and binds the dispatch receiver", async () => {
    const root = await createRoot()
    try {
      const name = Symbol("scoped")
      const key = Symbol("scope")
      const scoped = root.extend({ [key]: true })
      const receiver = { [filter]: (ctx: Context) => Reflect.get(ctx, key) === false }
      const local = mock(() => {})
      const global = mock(function(this: unknown, first: number, second: number) {
        expect(this).toBe(receiver)
        expect([first, second]).toEqual([1, 2])
      })
      scoped.once(name, local)
      scoped.on(name, global, { global: true })
      root.emit(receiver, name, 1, 2)
      expect(local).not.toHaveBeenCalled()
      expect(global).toHaveBeenCalledTimes(1)
      receiver[filter] = (ctx) => Reflect.get(ctx, key) === true
      root.emit(receiver, name, 1, 2)
      root.emit(receiver, name, 1, 2)
      expect(local).toHaveBeenCalledTimes(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("awaits an async pre-step listener and runs the continuation once in order", async () => {
    const root = await createRoot()
    try {
      const event = "agent/pre-step"
      const order: Array<string> = []
      root.on(event, (_step, _turn, next: () => string) => {
        order.push("inner")
        return next()
      })
      const mount = root.plugin((ctx) => {
        ctx.on(event, async (step: number, turn: number, next: () => Promise<string>) => {
          order.push(`outer ${turn}.${step}`)
          await Promise.resolve()
          return (await next()).toUpperCase()
        }, { prepend: true })
      })
      await mount.await()
      const run = () =>
        root.waterfall(event, 2, 1, async () => {
          order.push("fallback")
          return "enter"
        })
      expect(await run()).toBe("ENTER")
      expect(order).toEqual(["outer 1.2", "inner", "fallback"])
      await mount.dispose()
      expect(await run()).toBe("enter")
      expect(order.slice(3)).toEqual(["inner", "fallback"])
    } finally {
      await destroyRoot(root)
    }
  })
})
