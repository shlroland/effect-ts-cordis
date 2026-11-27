/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/invoke.spec.ts
 * Compat C1 — callable Service + intercept via getTraceable + EngineContext.resolveConfig.
 *
 * Uses Effect.scoped Context.make (not asCompat) so getTraceable is not wrapped by an
 * extra harness Proxy — use-site ctx rebind stays intact.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../../packages/core/src/bridge/Context.ts"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import * as EngineContext from "../../../packages/core/src/engine/EngineContext.ts"

describe("Functional Service", () => {
  test("functional service", async () => {
    interface Config {
      a?: number
      b?: number
      c?: number
      d?: number
    }

    type FooCallable = {
      (init?: Config): Config
    }

    class Foo extends Service {
      constructor(ctx: Context.Context, public config: Config) {
        super(ctx, "foo")
      }

      protected [Service.invoke](init?: Config) {
        expect(this.ctx).toBeTruthy()
        return {
          ...this.config,
          ...EngineContext.resolveConfig(this.ctx.engineContext, "foo"),
          ...init
        }
      }

      invoke() {
        return (this as any as FooCallable)()
      }

      extend(config?: Config) {
        return (this as any)[Service.extend]({
          config: { ...this.config, ...config }
        }) as Foo
      }
    }

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const root = yield* Context.make
      yield* Effect.promise(() => root.use(Foo, { a: 1 }))

      expect((root as any).foo()).toEqual({ a: 1 })
      const ctx1 = root.intercept("foo", { b: 2 })
      expect((ctx1 as any).foo()).toEqual({ a: 1, b: 2 })
      const foo1 = (ctx1 as any).foo
      expect(foo1).toBeInstanceOf(Foo)

      const foo2 = (root as any).foo.extend({ c: 3 })
      expect(foo2).toBeInstanceOf(Foo)
      expect(foo2()).toEqual({ a: 1, c: 3 })
      const foo3 = foo1.extend({ d: 4 })
      expect(foo3).toBeInstanceOf(Foo)
      expect(foo3.invoke()).toEqual({ a: 1, b: 2, d: 4 })

      expect(foo1.invoke()).toEqual({ a: 1, b: 2 })
    })))
  })

  test("uses the service shadow for callable extensions", async () => {
    class Dependency extends Service {
      constructor(ctx: Context.Context) {
        super(ctx, "dependency")
      }
    }

    class Callable extends Service {
      static inject = ["dependency"]

      constructor(ctx: Context.Context) {
        super(ctx, "callable")
      }

      protected [Service.invoke]() {
        return (this as any).ctx["dependency"] as Dependency
      }

      extend() {
        return (this as any)[Service.extend]() as Callable
      }
    }

    class Outer extends Service {
      static inject = ["callable"]

      constructor(ctx: Context.Context) {
        super(ctx, "outer")
      }

      call() {
        const callable = (this as any).ctx["callable"]
        return [callable(), callable.extend()()]
      }
    }

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const root = yield* Context.make
      yield* Effect.promise(() => root.use(Dependency))
      yield* Effect.promise(() => root.use(Callable))
      yield* Effect.promise(() => root.use(Outer))

      let result!: ReturnType<Outer["call"]>
      yield* Effect.promise(() =>
        root.inject(
          ["outer"],
          ((ctx: Context.Context) => {
            result = (ctx as any)["outer"].call()
          }) as any
        )
      )

      expect(result[0]).toBeInstanceOf(Dependency)
      expect(result[1]).toBeInstanceOf(Dependency)
    })))
  })
})
