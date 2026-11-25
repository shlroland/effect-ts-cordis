/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/associate.spec.ts
 * Compat C2b — nested service projection via Service.tracker.associate.
 */
import { describe, expect, test } from "bun:test"
import { Service } from "../../../src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"

describe("Association", () => {
  test("service injection", async () => {
    class Foo extends Service {
      qux = 1
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    class FooBar extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo.bar")
      }
    }

    const root = await createRoot()
    try {
      await root.use(Foo)
      const fiber = await root.use(FooBar) as CompatFiber
      expect((root as any).foo).toBeInstanceOf(Foo)
      expect((root as any).foo.bar).toBeInstanceOf(FooBar)
      expect((root as any).foo.qux).toBe(1)
      await fiber.dispose()
      expect((root as any).foo.bar).toBeUndefined()
    } finally {
      await destroyRoot(root)
    }
  })

  test("property injection", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    const root = await createRoot()
    try {
      root.provide("foo.bar")
      root.provide("foo.baz")
      await root.use(Foo)
      expect((root as any).foo).toBeInstanceOf(Foo)
      ;(root as any).foo.qux = 2
      ;(root as any).foo.bar = 3
      ;(root as any).foo.baz = function(this: Foo) {
        return this
      }

      await root.inject(
        ["foo"],
        ((ctx: CompatContext) => {
          expect((ctx as any).foo.qux).toBe(2)
          expect((ctx as any).foo.bar).toBe(3)
          expect(() => (ctx as any)["foo.qux"]).toThrow("cannot get property \"foo.qux\" without inject")
          expect((ctx as any)["foo.bar"]).toBe(3)
          expect((ctx as any).foo.baz()).toBeInstanceOf(Foo)
        }) as any
      )
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("associated type - service injection — needs mixin rename + session associate", () => undefined)

  test.skip("associated type - accessor injection — needs accessor + associate", () => undefined)

  test("associated access follows the service fiber", async () => {
    class Foo extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo")
      }
    }

    class FooBar extends Service {
      constructor(ctx: CompatContext) {
        super(ctx, "foo.bar")
      }

      hello() {
        return "bar"
      }
    }

    class Baz extends Service {
      static inject = ["foo", "foo.bar"]

      constructor(ctx: CompatContext) {
        super(ctx, "baz")
      }

      probe() {
        return (this as any).ctx.foo.bar.hello()
      }
    }

    class Qux extends Service {
      static inject = ["foo"]

      constructor(ctx: CompatContext) {
        super(ctx, "qux")
      }

      probe() {
        return (this as any).ctx.foo.bar.hello()
      }
    }

    const root = await createRoot()
    try {
      await root.use(Foo)
      await root.use(FooBar)
      await root.use(Baz)
      await root.use(Qux)

      expect((root as any).baz.probe()).toBe("bar")
      expect(() => (root as any).qux.probe()).toThrow("cannot get property \"foo.bar\" without inject")
      await root.inject(
        ["baz", "qux"],
        ((ctx: CompatContext) => {
          expect((ctx as any).baz.probe()).toBe("bar")
          expect(() => (ctx as any).qux.probe()).toThrow("cannot get property \"foo.bar\" without inject")
        }) as any
      )
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("inspect — needs custom util.inspect", () => undefined)
})
