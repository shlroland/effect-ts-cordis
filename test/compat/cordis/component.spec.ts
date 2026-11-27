/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/component.spec.ts
 * Compat C1 — apply fn/{apply}/plugin; skip inspect/registry/Service.init.
 */
import { describe, expect, mock, test } from "bun:test"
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

  test.skip("context inspect — needs custom util.inspect", () => undefined)

  test.skip("ctx.registry Map API — Cordis registry shape", () => undefined)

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
