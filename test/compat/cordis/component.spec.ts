/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/component.spec.ts
 * Compat C1 — component activation, registry, and disposal.
 */
import { describe, expect, mock, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { event } from "./utils.ts"

describe("Component", () => {
  test("apply functional component", async () => {
    const root = await createRoot()
    try {
      const callback = mock((_ctx: unknown, _options: unknown) => undefined)
      const options = { foo: "bar" }
      await root.use(callback as any, options)
      expect(callback.mock.calls).toHaveLength(1)
      expect(callback.mock.calls[0]![1]).toEqual(options)
    } finally {
      await destroyRoot(root)
    }
  })

  test("apply object component", async () => {
    const root = await createRoot()
    try {
      const callback = mock((_ctx: unknown, _options: unknown) => undefined)
      const options = { bar: "foo" }
      await root.use({ apply: callback }, options)
      expect(callback.mock.calls).toHaveLength(1)
      expect(callback.mock.calls[0]![1]).toEqual(options)
    } finally {
      await destroyRoot(root)
    }
  })

  test("apply component through ctx.plugin()", async () => {
    const root = await createRoot()
    try {
      const callback = mock((_ctx: unknown, _options: unknown) => undefined)
      const options = { foo: "bar" }
      await root.plugin(callback as any, options)
      expect(callback.mock.calls).toHaveLength(1)
      expect(callback.mock.calls[0]![1]).toEqual(options)
    } finally {
      await destroyRoot(root)
    }
  })

  test("component lookup tracks separate mounts until the last Instance is disposed", async () => {
    const root = await createRoot()
    try {
      const component = () => {}
      const first = root.registry.plugin(component)
      const second = root.plugin(component)
      const runtime = root.registry.get(component)
      expect(runtime?.fibers.size).toBe(2)
      expect(runtime?.fibers.has(await first.await())).toBe(true)
      expect(runtime?.fibers.has(await second.await())).toBe(true)
      await first.dispose()
      expect(root.registry.has(component)).toBe(true)
      expect(runtime?.fibers.size).toBe(1)
      await second.dispose()
      expect(root.registry.has(component)).toBe(false)
    } finally {
      await destroyRoot(root)
    }
  })

  test("apply invalid component", async () => {
    const root = await createRoot()
    try {
      expect(() => root.use(undefined as any)).toThrow()
      expect(() => root.use({} as any)).toThrow()
      expect(() => root.use({ apply: {} } as any)).toThrow()
    } finally {
      await destroyRoot(root)
    }
  })

  test("inactive context rejects effect/on after fiber dispose", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      let childCtx: CompatContext | undefined
      const fiber = await root.use((ctx: CompatContext) => {
        childCtx = ctx
        return () => {
          expect(() => ctx.effect(() => () => undefined)).toThrow("inactive context")
          expect(() => ctx.on("custom-event", () => undefined)).toThrow("inactive context")
        }
      })
      await (fiber as CompatFiber).dispose()
      expect(callback.mock.calls).toHaveLength(0)
      expect(childCtx).toBeDefined()
    } finally {
      await destroyRoot(root)
    }
  })

  test("nested components dispose listeners", async () => {
    const callback = mock(() => undefined)
    const component = async (ctx: CompatContext) => {
      ctx.on(event, callback)
      await ctx.use(async (inner: CompatContext) => {
        inner.on(event, callback)
        await inner.use((leaf: CompatContext) => {
          leaf.on(event, callback)
        })
      })
    }

    const root = await createRoot()
    try {
      root.on(event, callback)
      const fiber = await root.use(component)

      expect(callback.mock.calls).toHaveLength(0)
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(4)

      callback.mockClear()
      await (fiber as CompatFiber).dispose()
      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("a failed parent rolls back a provider while its nested consumer is still starting", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const cleanup = mock(() => undefined)
    try {
      root.logger.error = () => undefined
      const parent = root.plugin(async (ctx: CompatContext) => {
        await ctx.plugin((provider: CompatContext) => {
          provider.provide("nested-db", "live")
        })
        ctx.inject(["nested-db"], async (consumer) => {
          consumer.effect(() => cleanup)
          started.resolve()
          await resume.promise
        })
        await started.promise
        throw new Error("failed parent")
      })
      await expect(Promise.race([parent.await(), Bun.sleep(1000)])).rejects.toThrow("failed parent")
      expect(cleanup).toHaveBeenCalledTimes(1)
      expect(root.get("nested-db")).toBeUndefined()
    } finally {
      resume.resolve()
      await destroyRoot(root)
    }
  })

  test("a failed parent releases its nested component before await rejects", async () => {
    const root = await createRoot()
    const stopped = mock(() => undefined)
    let child: CompatFiber | undefined
    try {
      root.logger.error = () => undefined
      const parent = root.plugin(async (ctx: CompatContext) => {
        child = await ctx.plugin((inner: CompatContext) => {
          inner.provide("nested", "live")
          return stopped
        })
        expect(root.get("nested")).toBe("live")
        throw new Error("parent startup failed")
      })
      await expect(parent.await()).rejects.toThrow("parent startup failed")
      expect(parent.state).toBe(FiberState.FAILED)
      expect(child?.state).toBe(FiberState.DISPOSED)
      expect(root.get("nested")).toBeUndefined()
      expect(stopped).toHaveBeenCalledTimes(1)
      await parent.dispose()
      expect(stopped).toHaveBeenCalledTimes(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("context inspect — needs custom util.inspect", () => undefined)

  test("registry resolves a wrapped component and deletes all of its mounts", async () => {
    const root = await createRoot()
    try {
      const disposed = Promise.withResolvers<void>()
      const stop = mock(() => {
        if (stop.mock.calls.length === 2) disposed.resolve()
      })
      const component = {
        apply(ctx: CompatContext) {
          ctx.effect(() => stop)
        }
      }
      const first = await root.use(component)
      const second = await root.use(component.apply)
      const key = root.registry.resolve(component)
      expect(key).toBe(component.apply)
      const runtime = root.registry.get(key)!
      expect(runtime.fibers).toEqual(new Set([first, second]))
      expect([...root.registry.values()]).toContain(runtime)

      expect(root.registry.delete(key)).toBe(runtime)
      expect(root.registry.has(component)).toBe(false)
      await disposed.promise
      expect(stop).toHaveBeenCalledTimes(2)
    } finally {
      await destroyRoot(root)
    }
  })

  test.skip("compare snapshot / getHookSnapshot — Cordis events._hooks", () => undefined)

  test.skip("root dispose uid / _disposables — Cordis fiber internals", () => undefined)

  test("Service.init on plain class", async () => {
    const start = mock(() => undefined)
    const stop = mock(() => undefined)

    class Foo {
      [Service.init]() {
        start()
        return stop
      }
    }

    const root = await createRoot()
    try {
      const fiber = await root.use(Foo as any)
      expect(start.mock.calls).toHaveLength(1)
      expect(stop.mock.calls).toHaveLength(0)
      await (fiber as CompatFiber).dispose()
      expect(start.mock.calls).toHaveLength(1)
      expect(stop.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })
})
