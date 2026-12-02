/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/service.spec.ts
 * Compat C1 — provide, traceable Counter, and ctx.accessor.
 */
import { describe, expect, test } from "bun:test"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { Counter } from "./utils.ts"

describe("Service", () => {
  test("basic Service provide on construct", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    const root = await createRoot()
    try {
      await root.use(Foo)
      expect((root as any).foo).toBeInstanceOf(Foo)
    } finally {
      await destroyRoot(root)
    }
  })

  test("traceable effect (with inject)", async () => {
    class Foo extends Service {
      static inject = ["counter"]

      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }

      get value() {
        return (this.ctx as any).counter.value
      }

      increase() {
        return (this.ctx as any).counter.increase()
      }
    }

    const root = await createRoot()
    try {
      root.provide("counter")
      root.set("counter", new Counter(root))

      await root.use(Foo)
      ;(root as any).foo.increase()
      expect((root as any).foo.value).toBe(1)

      const fiber = await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          ;(root as any).foo.increase()
          expect((ctx as any).foo.value).toBe(2)
        }) as any
      ) as CompatFiber

      await fiber.dispose()
      ;(root as any).foo.increase()
      expect((root as any).foo.value).toBe(3)
    } finally {
      await destroyRoot(root)
    }
  })

  test("traceable effect (without inject)", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }

      get value() {
        return (this.ctx as any).counter.value
      }

      increase() {
        return (this.ctx as any).counter.increase()
      }
    }

    const root = await createRoot()
    try {
      root.provide("counter")
      root.set("counter", new Counter(root))

      await root.use(Foo)
      ;(root as any).foo.increase()
      expect((root as any).foo.value).toBe(1)

      const fiber = await root.inject(
        ["foo"],
        ((_ctx: CompatContext) => {
          ;(root as any).foo.increase()
          expect((root as any).foo.value).toBe(2)
        }) as any
      ) as CompatFiber

      await fiber.dispose()
      ;(root as any).foo.increase()
      expect((root as any).foo.value).toBe(3)
    } finally {
      await destroyRoot(root)
    }
  })

  test("accessor get, set, and removal", async () => {
    const root = await createRoot()
    try {
      let stored = 1
      const dispose = root.accessor("foo", {
        get() {
          return stored
        },
        set(value) {
          stored = value as number
          return true
        }
      })
      expect((root as any).foo).toBe(1)
      ;(root as any).foo = 4
      expect((root as any).foo).toBe(4)
      expect("foo" in root).toBe(true)

      const readonly = root.accessor("bar", {
        get() {
          return "bar"
        }
      })
      expect((root as any).bar).toBe("bar")
      expect(() => {
        ;(root as any).bar = "no"
      }).toThrow()
      expect((root as any).bar).toBe("bar")

      expect(() => root.accessor("foo", { get: () => 0 })).toThrow(/already declared as accessor/)
      expect(() => root.provide("foo")).toThrow(/already declared as accessor/)

      root.provide("baz", 1)
      expect(() => root.accessor("baz", { get: () => 0 })).toThrow(/already declared as service/)

      await Promise.resolve(dispose())
      expect((root as any).foo).toBeUndefined()
      expect("foo" in root).toBe(false)
      await Promise.resolve(readonly())
      expect((root as any).bar).toBeUndefined()
    } finally {
      await destroyRoot(root)
    }
  })
})
