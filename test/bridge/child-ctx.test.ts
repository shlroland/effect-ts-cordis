/**
 * Cordis childCtx — Context.extend({ fiber }) + class plugins receive child-shaped ctx.
 */
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as Context from "../../packages/core/src/bridge/Context.ts"
import { Service } from "../../packages/core/src/bridge/Service.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"

class FiberProbe extends Service {
  static override readonly provide = "probe"
  readonly seenFiber: Instance.Instance

  constructor(ctx: Context.Context) {
    super(ctx, "probe")
    this.seenFiber = ctx.fiber
  }
}

describe("childCtx (extend fiber)", () => {
  test("extend({ fiber }) shares registry/events and overrides fiber", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const child = yield* Instance.make({ name: "child", parent: ctx.fiber })
      const childCtx = ctx.extend({ fiber: child })

      expect(child).toBe(childCtx.fiber)
      expect(childCtx.fiber).not.toBe(ctx.fiber)
      expect(childCtx.serviceRegistry).toBe(ctx.serviceRegistry)
      expect(childCtx.events).toBe(ctx.events)
      expect(childCtx.engineContext).toBe(ctx.engineContext)
    })))
  })

  test("class plugin ctor receives childCtx whose fiber is the node Instance", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const mount = yield* Effect.promise(() => ctx.plugin(FiberProbe))
      const node = mount

      const probe = (ctx as any).probe as FiberProbe
      expect(probe).toBeInstanceOf(FiberProbe)
      expect(probe.seenFiber).toBe(node)
      expect(probe.seenFiber).not.toBe(ctx.fiber)
    })))
  })

  test("childCtx.on listeners dispose with the child Instance", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Context.make
      const child = yield* Instance.make({ name: "listener-child", parent: ctx.fiber })
      const childCtx = ctx.extend({ fiber: child })

      let hits = 0
      childCtx.on("ping", () => {
        hits += 1
      })

      yield* Effect.promise(() => ctx.parallel("ping", undefined))
      expect(hits).toBe(1)

      yield* Instance.dispose(child)

      yield* Effect.promise(() => ctx.parallel("ping", undefined))
      expect(hits).toBe(1)
    })))
  })
})
