/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/intercept.spec.ts
 * Compat C2a.1 — context intercepts + fiber.inject config via resolveIntercept.
 */
import { describe, expect, test } from "bun:test"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import * as EngineContext from "../../../packages/core/src/engine/EngineContext.ts"
import { type CompatContext, createRoot, destroyRoot } from "./harness.ts"

interface Config {
  a?: number
  b?: number
  c?: number
  tags?: Array<string>
}

class Foo extends Service {
  constructor(ctx: CompatContext) {
    super(ctx, "foo")
  }

  config() {
    return (this as any)[Service.resolveIntercept]() as Config
  }
}

class Bar extends Service {
  static inject = { foo: { a: 2 } }

  constructor(ctx: CompatContext) {
    super(ctx, "bar")
  }

  config() {
    return ((this as any).ctx.foo as Foo).config()
  }
}

describe("Intercept", () => {
  test("merge context intercepts from outer to inner", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      expect(((root as any).foo as Foo).config()).toEqual({})
      const ctx = root.intercept("foo", { a: 1, b: 1 }).intercept("foo", { b: 2 })
      expect(EngineContext.resolveConfig(ctx.engineContext, "foo")).toEqual({ a: 1, b: 2 })
      expect(((ctx as any).foo as Foo).config()).toEqual({ a: 1, b: 2 })
    } finally {
      await destroyRoot(root)
    }
  })

  test("merge injected config under context intercepts", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      let config!: Config
      await root.intercept("foo", { b: 2 }).inject(
        { foo: { a: 1, b: 1 } },
        ((ctx: CompatContext) => {
          config = ((ctx.intercept("foo", { c: 3 }) as any).foo as Foo).config()
        }) as any
      )
      expect(config).toEqual({ a: 1, b: 2, c: 3 })
    } finally {
      await destroyRoot(root)
    }
  })

  test("take injected config from the declaring fiber", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      const configs: Array<Config> = []
      await root.inject(
        { foo: { a: 1 } },
        (async (ctx: CompatContext) => {
          await ctx.use(
            ((inner: CompatContext) => {
              configs.push(((inner as any).foo as Foo).config())
            }) as any
          )
          await ctx.inject(
            { foo: { b: 2 } },
            ((inner: CompatContext) => {
              configs.push(((inner as any).foo as Foo).config())
            }) as any
          )
        }) as any
      )
      expect(configs).toEqual([{ a: 1 }, { b: 2 }])
    } finally {
      await destroyRoot(root)
    }
  })

  test("stop looking for injected config at an isolation boundary", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      const label = Symbol("foo")
      await root.isolate("foo", label).use(Foo as any)
      let config!: Config
      await root.inject(
        { foo: { a: 1 } },
        (async (ctx: CompatContext) => {
          await ctx.use(
            ((inner: CompatContext) => {
              config = (inner.isolate("foo", label).get("foo") as Foo).config()
            }) as any
          )
        }) as any
      )
      expect(config).toEqual({})
    } finally {
      await destroyRoot(root)
    }
  })

  test("take no injected config for own provisions", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      let configs!: Array<Config>
      await root.inject(
        { foo: { a: 1 } },
        ((ctx: CompatContext) => {
          const isolated = ctx.isolate("foo")
          const _own = new Foo(isolated as any)
          void _own
          configs = [
            ((ctx as any).foo as Foo).config(),
            ((isolated as any).foo as Foo).config(),
            ((isolated.intercept("foo", { b: 2 }) as any).foo as Foo).config()
          ]
        }) as any
      )
      expect(configs).toEqual([{ a: 1 }, {}, { b: 2 }])
    } finally {
      await destroyRoot(root)
    }
  })

  test("take injected config from the def site", async () => {
    const root = await createRoot()
    try {
      await root.use(Foo as any)
      await root.use(Bar as any)
      expect(((root.intercept("foo", { b: 1 }) as any).bar as Bar).config()).toEqual({ a: 2, b: 1 })
    } finally {
      await destroyRoot(root)
    }
  })

  test("custom merge", async () => {
    class Tagged extends Foo {
      [Service.mergeIntercept](...configs: Array<Config>) {
        return { tags: configs.flatMap((config) => config.tags ?? []) }
      }
    }

    const root = await createRoot()
    try {
      await root.use(Tagged as any)
      let config!: Config
      await root.intercept("foo", { tags: ["outer"] }).inject(
        { foo: { tags: ["inject"] } },
        ((
          ctx: CompatContext
        ) => {
          config = ((ctx.intercept("foo", { tags: ["inner"] }) as any).foo as Foo).config()
        }) as any
      )
      expect(config).toEqual({ tags: ["inject", "outer", "inner"] })
    } finally {
      await destroyRoot(root)
    }
  })
})
