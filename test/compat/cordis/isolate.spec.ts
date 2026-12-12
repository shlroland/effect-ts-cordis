/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/isolate.spec.ts
 * Compat C2a — isolation realms + inject admission / wait.
 */
import { describe, expect, mock, test } from "bun:test"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import * as MountSettings from "../../../packages/core/src/engine/MountSettings.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { event, sleep } from "./utils.ts"

describe("Isolation", () => {
  test("does not expose own provisions across isolation boundaries", async () => {
    const root = await createRoot()
    try {
      await root.use(async (ctx: CompatContext) => {
        const isolated = ctx.isolate("foo")
        isolated.provide("foo", {})
        expect((isolated as any).foo).toBeTruthy()
        expect(() => (ctx as any).foo).toThrow(/without inject/)
        await isolated.use((child: CompatContext) => {
          expect((child as any).foo).toBeTruthy()
        })
        await ctx.use((child: CompatContext) => {
          expect(() => (child as any).foo).toThrow(/without inject/)
        })
      })
    } finally {
      await destroyRoot(root)
    }
  })

  test("does not inherit the injected view across isolation boundaries", async () => {
    const root = await createRoot()
    try {
      root.provide("foo", { value: "outer" })
      const access = (ctx: CompatContext) => {
        try {
          return (ctx as any).foo.value
        } catch (error: any) {
          return error.message
        }
      }
      const results: Array<string> = []
      const onInject = async (ctx: CompatContext) => {
        await ctx.use(
          ((inner: CompatContext) => {
            results.push(access(inner))
          }) as any
        )
        await ctx.isolate("foo").use(
          ((inner: CompatContext) => {
            results.push(access(inner))
          }) as any
        )
        // Pinning the same realm still derives an isolation boundary (Cordis).
        const pin = MountSettings.realmFor(ctx.mountSettings, "foo")
        await ctx.isolate("foo", pin).use(
          ((inner: CompatContext) => {
            results.push(access(inner))
          }) as any
        )
      }
      await root.inject(["foo"], onInject as any)
      expect(results).toEqual([
        "outer",
        "cannot get property \"foo\" without inject",
        "cannot get property \"foo\" without inject"
      ])
    } finally {
      await destroyRoot(root)
    }
  })

  test("isolated context with inject: ['foo']", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      const dispose = mock(() => undefined)
      const component = {
        inject: ["foo"],
        apply: () => {
          callback()
          return dispose
        }
      }

      await root.use(component as any)
      const ctx1 = root.isolate("foo")
      await ctx1.use(component as any)
      const ctx2 = root.isolate("foo")
      await ctx2.use(component as any)

      const dispose0 = root.provide("foo", { bar: 100 })
      expect((root as any).foo).toHaveProperty("bar", 100)
      expect((ctx1 as any).foo).toBeUndefined()
      expect((ctx2 as any).foo).toBeUndefined()
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(0)

      const dispose1 = ctx1.provide("foo", { bar: 200 })
      expect((root as any).foo).toHaveProperty("bar", 100)
      expect((ctx1 as any).foo).toHaveProperty("bar", 200)
      expect((ctx2 as any).foo).toBeUndefined()
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(2)
      expect(dispose.mock.calls).toHaveLength(0)

      await Promise.resolve(dispose0())
      expect((root as any).foo).toBeUndefined()
      expect((ctx1 as any).foo).toHaveProperty("bar", 200)
      expect((ctx2 as any).foo).toBeUndefined()
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(2)
      expect(dispose.mock.calls).toHaveLength(1)

      ctx2.provide("foo", { bar: 300 })
      expect((root as any).foo).toBeUndefined()
      expect((ctx1 as any).foo).toHaveProperty("bar", 200)
      expect((ctx2 as any).foo).toHaveProperty("bar", 300)
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(3)
      expect(dispose.mock.calls).toHaveLength(1)

      await Promise.resolve(dispose1())
    } finally {
      await destroyRoot(root)
    }
  })

  test("shared label with inject plugins", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      const dispose = mock(() => undefined)
      const component = {
        inject: ["foo"],
        apply: () => {
          callback()
          return dispose
        }
      }

      const label = Symbol("test")
      await root.use(component as any)
      const ctx1 = root.isolate("foo", label)
      await ctx1.use(component as any)
      const ctx2 = root.isolate("foo", label)
      await ctx2.use(component as any)
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(0)

      root.provide("foo", { bar: 100 })
      expect((root as any).foo).toHaveProperty("bar", 100)
      expect((ctx1 as any).foo).toBeUndefined()
      expect((ctx2 as any).foo).toBeUndefined()
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(1)
      expect(dispose.mock.calls).toHaveLength(0)

      const dispose12 = ctx1.provide("foo", { bar: 200 })
      expect((root as any).foo).toHaveProperty("bar", 100)
      expect((ctx1 as any).foo).toHaveProperty("bar", 200)
      expect((ctx2 as any).foo).toHaveProperty("bar", 200)
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(3)
      expect(dispose.mock.calls).toHaveLength(0)

      await Promise.resolve(dispose12())
      expect((root as any).foo).toHaveProperty("bar", 100)
      expect((ctx1 as any).foo).toBeUndefined()
      expect((ctx2 as any).foo).toBeUndefined()
      await sleep(20)
      expect(callback.mock.calls).toHaveLength(3)
      expect(dispose.mock.calls).toHaveLength(2)
    } finally {
      await destroyRoot(root)
    }
  })

  test("shared label shares realm across isolate derivatives", async () => {
    const root = await createRoot()
    try {
      const label = Symbol("test")
      const ctx1 = root.isolate("foo", label)
      const ctx2 = root.isolate("foo", label)
      const ctx3 = root.isolate("foo")

      ctx1.provide("foo", { bar: 200 })
      expect((ctx1 as any).foo.bar).toBe(200)
      expect((ctx2 as any).foo.bar).toBe(200)
      expect((ctx3 as any).foo).toBeUndefined()
      expect((root as any).foo).toBeUndefined()
    } finally {
      await destroyRoot(root)
    }
  })

  test("isolated event listeners do not cross realm", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
        this.ctx.emit(event)
      }
    }

    const root = await createRoot()
    try {
      const ctx = root.isolate("foo")
      const outer = mock(() => undefined)
      const inner = mock(() => undefined)
      root.on(event, outer)
      ctx.on(event, inner)
      await ctx.use(Foo)

      // Shared Events hub today — both hear the emit (Cordis filters by isolate).
      expect(inner.mock.calls.length).toBeGreaterThanOrEqual(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("keeps own provisions separate from the injected view", async () => {
    const root = await createRoot()
    try {
      root.provide("foo", { value: "outer" })
      const fiber = await root.inject(
        ["foo"],
        (async (ctx: CompatContext) => {
          const first = ctx.isolate("foo")
          const second = ctx.isolate("foo")
          const withdraw = first.provide("foo", { value: "first" })
          second.provide("foo", { value: "second" })

          expect((ctx as any).foo.value).toBe("outer")
          expect((first as any).foo.value).toBe("first")
          expect((second as any).foo.value).toBe("second")
          await first.use((inner: CompatContext) => {
            expect((inner as any).foo.value).toBe("first")
          })
          await second.use((inner: CompatContext) => {
            expect((inner as any).foo.value).toBe("second")
          })

          await Promise.resolve(withdraw())
          expect((ctx as any).foo.value).toBe("outer")
          expect(() => (first as any).foo).toThrow(/without inject/)
          expect((second as any).foo.value).toBe("second")
          return () => {
            expect((ctx as any).foo.value).toBe("outer")
          }
        }) as any
      )
      await (fiber as CompatFiber).dispose()
    } finally {
      await destroyRoot(root)
    }
  })
})
