/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/reflect.spec.ts
 * Compat C2b — access gates, extended properties, and dispose during notification.
 */
import { describe, expect, mock, test } from "bun:test"
import { types } from "node:util"
import * as Context from "../../../packages/core/src/bridge/Context.ts"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"

describe("Reflect", () => {
  test("Context.is()", async () => {
    const root = await createRoot()
    try {
      expect(Context.is(root)).toBe(true)
      expect(Context.is({})).toBe(false)
      expect(Context.is(null)).toBe(false)
    } finally {
      await destroyRoot(root)
    }
  })

  test("access check", async () => {
    const root = await createRoot()
    try {
      await root.use((ctx: CompatContext) => {
        expect(() => (ctx as any)["prototype"]).not.toThrow()
        expect(() => ctx.constructor).not.toThrow()
        expect(() => (ctx as any).bar).toThrow("cannot get property \"bar\" without inject")
        expect(() => {
          ;(ctx as any).bar = 0
        }).toThrow("cannot set property \"bar\" without provide")
      })

      await root.use((ctx: CompatContext) => {
        expect(() => {
          ;(ctx as any).foo = 0
        }).toThrow("cannot set property \"foo\" without provide")
        expect(() => ctx.provide("foo")).not.toThrow()
        // Cordis names the providing fiber; ours is the plugin Instance (`anonymous#N`).
        expect(() => ctx.provide("foo")).toThrow(/service "foo" has been registered at </)
        expect(() => {
          ;(ctx as any).foo = 0
        }).not.toThrow()
      })
    } finally {
      await destroyRoot(root)
    }
  })

  test("service injection", async () => {
    const root = await createRoot()
    const warn = mock(() => undefined)
    root.logger.warn = warn
    try {
      root.mixin("foo", ["bar"])
      root.provide("foo")
      root.set("foo", { bar: 1 })

      expect(root.get("foo")).toBeTruthy()
      expect(root.get("bar")).toBeUndefined()
      expect(root.extend({ baz: 1 }).get("baz")).toBeUndefined()

      await root.inject(["foo"], async (ctx: CompatContext) => {
        warn.mockClear()
        expect(warn.mock.calls).toHaveLength(0)

        await ctx.extend({ baz: 2 }).use((inner: CompatContext) => {
          warn.mockClear()
          expect((inner as CompatContext & { baz: number }).baz).toBe(2)
          expect(warn.mock.calls).toHaveLength(0)
        })
      })
    } finally {
      await destroyRoot(root)
    }
  })

  test("access error", async () => {
    const root = await createRoot()
    try {
      root.provide("foo")
      root.set("foo", { bar: 1 })

      function capture(callback: () => void) {
        try {
          callback()
        } catch (error) {
          return error as Error
        }
        throw new Error("expected an access error")
      }

      function getBar(ctx: CompatContext) {
        return (ctx as any).bar
      }

      function setBar(ctx: CompatContext) {
        ;(ctx as any).bar = 0
      }

      const fiber = await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          for (const [name, callback] of [["getBar", getBar], ["setBar", setBar]] as const) {
            const error = capture(() => callback(ctx))
            expect(types.isNativeError(error)).toBe(true)
            expect(error.stack!.split("\n")[1]).toMatch(new RegExp(`^\\s+at ${name} `))
          }
        }) as any
      ) as CompatFiber

      await fiber.dispose()

      function getFoo() {
        return ((fiber as any).ctx as CompatContext as any).foo
      }

      const error = capture(getFoo)
      expect(types.isNativeError(error)).toBe(true)
      expect(error.message).toBe("cannot get required service \"foo\" in inactive context")
      expect(error.stack!.split("\n")[1]).toMatch(/^\s+at getFoo /)
    } finally {
      await destroyRoot(root)
    }
  })

  test("service inject leak", async () => {
    const root = await createRoot()
    try {
      root.provide("foo")
      root.set("foo", { bar: 1 })
      const fiber = await root.inject(["foo"], (() => undefined) as any) as CompatFiber
      expect(((fiber as any).ctx as any).foo).toBeTruthy()
      await fiber.dispose()
      expect(() => ((fiber as any).ctx as any).foo).toThrow(
        "cannot get required service \"foo\" in inactive context"
      )
    } finally {
      await destroyRoot(root)
    }
  })

  test("does not load a fiber disposed during service notification", async () => {
    const root = await createRoot()
    const apply = mock((_ctx: CompatContext, _config: { id: number }) => undefined)
    const component = { inject: ["foo"], apply }
    try {
      const fiber1 = root.use(component, { id: 1 }) as CompatFiber
      const fiber2 = root.use(component, { id: 2 }) as CompatFiber
      root.on("internal/status", (fiber: CompatFiber) => {
        if (fiber === Object.getPrototypeOf(fiber1) && fiber.state === FiberState.LOADING) {
          void fiber2.dispose()
        }
      })

      root.provide("foo", {})
      await fiber1
      expect(apply.mock.calls.map((call) => (call as Array<{ id: number }>)[1]?.id)).toEqual([1])
      expect(fiber2.state).toBe(FiberState.DISPOSED)
    } finally {
      await destroyRoot(root)
    }
  })
})
