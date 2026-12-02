/**
 * `ctx.plugin(component, config, name, { inject })`: an `inject` declared outside the component, as a DSH entry's
 * `inject` is. Its record values are the config a service reads through `Service.resolveIntercept`, and they override
 * the component's own `inject` the way DSH's `Inject.resolve` does.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service } from "../../packages/core/src/bridge/Service.ts"

interface Config {
  a?: number
  b?: number
}

class Foo extends Service {
  constructor(ctx: Context.Context) {
    super(ctx, "foo")
  }

  config() {
    return (this as any)[Service.resolveIntercept]() as Config
  }
}

/** Mount a consumer under a root that provides `foo`, and return the config it read. */
const consume = (
  component: Record<string, unknown> | undefined,
  inject: Record<string, unknown> | ReadonlyArray<string> | undefined
) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const ctx = yield* Context.make
    yield* Effect.promise(() => ctx.use(Foo as any))
    let seen: Config | undefined
    const plugin = Object.assign(
      (child: Context.Context) => {
        seen = ((child as any).foo as Foo).config()
      },
      component ?? {}
    )
    yield* Effect.promise(() =>
      ctx.plugin(plugin as any, undefined, "consumer", inject === undefined ? undefined : { inject: inject as any })
    )
    return seen
  })))

describe("ctx.plugin options.inject", () => {
  test("a record value in the entry is the config the service reads", async () => {
    expect(await consume(undefined, { foo: { a: 1 } })).toEqual({ a: 1 })
  })

  test("the entry overrides the component's own config for that name, as DSH does", async () => {
    expect(await consume({ inject: { foo: { a: 2 } } }, { foo: { b: 1 } })).toEqual({ b: 1 })
  })

  test("an array name in the entry clears the component's own config, as DSH does", async () => {
    expect(await consume({ inject: { foo: { a: 2 } } }, ["foo"])).toEqual({})
  })

  test("without an entry inject the component's own config is kept", async () => {
    expect(await consume({ inject: { foo: { a: 2 } } }, undefined)).toEqual({ a: 2 })
  })
})
