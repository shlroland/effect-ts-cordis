/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/reflect.spec.ts
 * Compat C2b — unlock access gates / inactive ctx; remainder still skipped.
 */
import { describe, expect, test } from "bun:test"
import { types } from "node:util"
import * as Context from "../../../packages/core/src/bridge/Context.ts"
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

  test.skip("service injection — needs warn + logger + mixin get semantics", () => undefined)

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

  test.skip(
    "does not load a fiber disposed during service notification — needs internal/status + mid-notify dispose",
    () => undefined
  )
})
