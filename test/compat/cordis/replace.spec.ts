/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/replace.spec.ts
 * Compat C2b — registry.replace moves fibers onto a new component.
 */
import { describe, expect, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { type CompatContext, createRoot, destroyRoot, withRoot } from "./harness.ts"

const schema = (validate: (value: { foo: number }) => { foo: number; version: number }) => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value: { foo: number }) => ({ value: validate(value) })
  }
})

describe("Replace", () => {
  test("swaps the implementation behind a fiber in place", async () => {
    const root = await createRoot()
    const disposed: Array<string> = []
    const nextCalls: Array<unknown> = []
    const old = (_ctx: CompatContext, config: unknown) => {
      void config
      return () => {
        disposed.push("old")
      }
    }
    const next = (_ctx: CompatContext, config: unknown) => {
      nextCalls.push(config)
    }
    try {
      const fiber = await root.use(old, { foo: 1 })
      const { uid } = fiber
      const replaced = root.registry.replace(old, next)
      await Promise.all(replaced.map((mounted) => mounted.await()))
      expect(replaced).toHaveLength(1)
      expect(disposed).toEqual(["old"])
      expect(nextCalls).toEqual([{ foo: 1 }])
      expect(fiber.uid).toBe(uid)
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(fiber.runtime).toBe(root.registry.get(next))
      expect([...root.registry.keys()]).toEqual([next])
    } finally {
      await destroyRoot(root)
    }
  })

  test("emits internal/replace for each moved fiber", async () => {
    const root = await createRoot()
    const old = () => undefined
    const next = () => undefined
    const runtimes: Array<unknown> = []
    try {
      root.on("internal/replace", (fiber: { runtime: unknown }) => {
        runtimes.push(fiber.runtime)
      })
      const a = await root.use(old)
      const b = await root.use(old)
      const replaced = root.registry.replace(old, next)
      expect(replaced).toContain(a)
      expect(replaced).toContain(b)
      expect(replaced).toHaveLength(2)
      expect(runtimes).toEqual([root.registry.get(next), root.registry.get(next)])
    } finally {
      await destroyRoot(root)
    }
  })

  test("moves and restarts every fiber before notifying a throwing replace listener", () =>
    withRoot(async (root) => {
      const applied: Array<unknown> = []
      const old = () => undefined
      const next = (_ctx: CompatContext, config: unknown) => {
        applied.push(config)
      }
      const a = await root.use(old, "a")
      const b = await root.use(old, "b")
      const stop = root.on("internal/replace", () => {
        throw new Error("listener failure")
      })
      expect(() => root.registry.replace(old, next)).toThrow("listener failure")
      stop()
      await Promise.all([a.await(), b.await()])
      const fibers = root.registry.get(next)?.fibers
      expect(fibers?.has(a)).toBe(true)
      expect(fibers?.has(b)).toBe(true)
      expect(applied.sort()).toEqual(["a", "b"])
      await a.dispose()
      await b.dispose()
      expect(root.registry.size).toBe(0)
    }))

  test("validates the config with the new schema", async () => {
    const root = await createRoot()
    const applied: Array<unknown> = []
    const old = {
      Config: schema((value) => ({ ...value, version: 1 })),
      apply() {}
    }
    const next = {
      Config: schema((value) => ({ ...value, version: 2 })),
      apply(_ctx: CompatContext, config: unknown) {
        applied.push(config)
      }
    }
    try {
      await root.use(old, { foo: 1 })
      await Promise.all(root.registry.replace(old, next).map((fiber) => fiber.await()))
      expect(applied).toEqual([{ foo: 1, version: 2 }])
    } finally {
      await destroyRoot(root)
    }
  })

  test("takes the dependencies of the new component", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    const old = { apply() {} }
    const next = {
      inject: ["dep"],
      apply() {
        applied.push(1)
      }
    }
    try {
      const fiber = await root.use(old)
      root.registry.replace(old, next)
      await fiber.await()
      expect(Object.keys(fiber.inject)).toEqual(["dep"])
      expect(fiber.state).toBe(FiberState.PENDING)
      expect(applied).toEqual([])
      root.provide("dep", {})
      await fiber.await()
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("preserves each mount's extra requirements and inject overrides", () =>
    withRoot(async (root) => {
      const old = () => undefined
      const applied: Array<unknown> = []
      const next = {
        inject: { dep: "default" },
        apply(_ctx: CompatContext, config: unknown) {
          applied.push(config)
        }
      }
      root.provide("dep", {})
      const held = await root.plugin(old, "held", undefined, { inject: { dep: "override", late: null } })
      const ready = await root.plugin(old, "ready", undefined, { inject: ["dep"] })
      root.registry.replace(old, next)
      await Promise.all([held.await(), ready.await()])
      expect(held.inject).toEqual({ dep: "override", late: null })
      expect(held.state).toBe(FiberState.PENDING)
      expect(ready.inject).toEqual({ dep: null })
      expect(ready.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual(["ready"])
      root.provide("late", {})
      await held.await()
      expect(applied).toEqual(["ready", "held"])
    }))

  test("lets the old disposer read its injected services until cleanup finishes", () =>
    withRoot(async (root) => {
      await root.plugin((ctx) => {
        ctx.provide("db", "available")
      })
      const history: Array<unknown> = []
      const old = {
        inject: ["db"],
        apply(ctx: CompatContext) {
          history.push(Reflect.get(ctx, "db"))
          return async () => {
            await Promise.resolve()
            history.push(Reflect.get(ctx, "db"))
          }
        }
      }
      const fiber = await root.plugin(old)
      root.registry.replace(old, () => {
        history.push("new")
      })
      await fiber.await()
      expect(history).toEqual(["available", "available", "new"])
      expect(fiber.inject).toEqual({})
    }))

  test("starts a pending fiber when the new component drops the missing dependency", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    const old = { inject: ["missing"], apply() {} }
    const next = () => {
      applied.push(1)
    }
    try {
      const fiber = await root.use(old)
      expect(fiber.state).toBe(FiberState.PENDING)
      root.registry.replace(old, next)
      await fiber.await()
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("starts a pending fiber when the new component injects an available service", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    try {
      root.provide("available", {})
      const old = { inject: ["missing"], apply() {} }
      const fiber = await root.use(old)
      expect(fiber.state).toBe(FiberState.PENDING)
      root.registry.replace(old, {
        inject: ["available"],
        apply() {
          applied.push(1)
        }
      })
      await fiber.await()
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("stops depending on a dependency that the new component drops", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    try {
      const provider = await root.use((ctx: CompatContext) => {
        ctx.provide("dep", {})
      })
      const old = { inject: ["dep"], apply() {} }
      const fiber = await root.use(old)
      root.registry.replace(old, () => {
        applied.push(1)
      })
      await fiber.await()
      await Promise.race([
        provider.restart(),
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("not settled")), 1000)
        })
      ])
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("reloads a consumer of a replaced service", async () => {
    const root = await createRoot()
    const values: Array<string> = []
    const old = (ctx: CompatContext) => {
      ctx.provide("replaced", { value: "old" })
    }
    const next = (ctx: CompatContext) => {
      ctx.provide("replaced", { value: "next" })
    }
    try {
      await root.use(old)
      const consumer = await root.use({
        inject: ["replaced"],
        apply: (ctx: CompatContext) => {
          values.push((ctx.get("replaced") as { value: string }).value)
        }
      })
      const [fiber] = root.registry.replace(old, next)
      await fiber?.await()
      await consumer.await()
      expect(values).toEqual(["old", "next"])
      expect(consumer.state).toBe(FiberState.ACTIVE)
    } finally {
      await destroyRoot(root)
    }
  })

  test("merges the fibers into a registered component", async () => {
    const root = await createRoot()
    const nextCalls: Array<unknown> = []
    const old = (_ctx: CompatContext, config: unknown) => {
      void config
    }
    const next = (_ctx: CompatContext, config: unknown) => {
      nextCalls.push(config)
    }
    try {
      const a = await root.use(old, "a")
      const b = await root.use(next, "b")
      root.registry.replace(old, next)
      await a.await()
      expect(root.registry.size).toBe(1)
      expect(a.runtime).toBe(b.runtime)
      expect([...a.runtime!.fibers].map((fiber) => fiber.config).sort()).toEqual(["a", "b"])
      expect(nextCalls).toEqual(["b", "a"])
    } finally {
      await destroyRoot(root)
    }
  })

  test("restarts a failed fiber", async () => {
    const root = await createRoot()
    const applied: Array<number> = []
    try {
      const old = () => {
        throw new Error("failed")
      }
      const fiber = root.use(old)
      await fiber.await().catch(() => undefined)
      expect(fiber.state).toBe(FiberState.FAILED)
      root.registry.replace(old, () => {
        applied.push(1)
      })
      await fiber.await()
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(applied).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("leaves a fiber failed when the new component fails to apply", async () => {
    const root = await createRoot()
    try {
      const old = () => undefined
      const fiber = await root.use(old)
      root.registry.replace(old, () => {
        throw new Error("failed")
      })
      await expect(fiber.await()).rejects.toThrow("failed")
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("forwards the old component to the new one", async () => {
    const root = await createRoot()
    const oldCalls: Array<number> = []
    const applyCalls: Array<number> = []
    const old = () => {
      oldCalls.push(1)
    }
    const apply = () => {
      applyCalls.push(1)
    }
    const next = { inject: ["dep"], apply }
    try {
      const first = await root.use(old)
      root.registry.replace(old, next)
      const second = root.use(old)
      expect(Object.keys(second.inject)).toEqual(["dep"])
      expect(second.runtime).toBe(root.registry.get(next))
      expect(root.registry.get(old)).toBe(root.registry.get(next))
      expect(root.registry.size).toBe(1)
      expect([...root.registry.keys()]).toEqual([apply])
      root.provide("dep", {})
      await Promise.all([first.await(), second.await()])
      expect(oldCalls).toEqual([1])
      expect(applyCalls).toEqual([1, 1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("shares replacement aliases with existing and newly derived contexts", () =>
    withRoot(async (root) => {
      const derived = root.isolate("one")
      const calls: Array<string> = []
      const old = () => {
        calls.push("old")
      }
      const next = () => {
        calls.push("next")
      }
      const first = await root.plugin(old)
      root.registry.replace(old, next)
      await first.await()
      await derived.plugin(old)
      await root.isolate("two").plugin(old)
      expect(calls).toEqual(["old", "next", "next", "next"])
      expect(derived.registry.get(old)).toBe(root.registry.get(next))
      expect(root.registry.size).toBe(1)
    }))

  test("forwards a component that is not registered", async () => {
    const root = await createRoot()
    const oldCalls: Array<number> = []
    const nextCalls: Array<number> = []
    const old = () => {
      oldCalls.push(1)
    }
    const next = () => {
      nextCalls.push(1)
    }
    try {
      expect(root.registry.replace(old, next)).toEqual([])
      expect(root.registry.size).toBe(0)
      await root.use(old)
      expect(oldCalls).toEqual([])
      expect(nextCalls).toEqual([1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("follows a chain of replacements", async () => {
    const root = await createRoot()
    const a = () => undefined
    const b = () => undefined
    const c = () => undefined
    try {
      const fiber = await root.use(a)
      root.registry.replace(a, b)
      root.registry.replace(a, c)
      await fiber.await()
      expect(fiber.runtime).toBe(root.registry.get(c))
      expect([...root.registry.keys()]).toEqual([c])
    } finally {
      await destroyRoot(root)
    }
  })

  test("switches back to a replaced component", async () => {
    const root = await createRoot()
    const aCalls: Array<number> = []
    const a = () => {
      aCalls.push(1)
    }
    const b = () => undefined
    try {
      const fiber = await root.use(a)
      root.registry.replace(a, b)
      root.registry.replace(b, a)
      await fiber.await()
      expect(fiber.runtime).toBe(root.registry.get(a))
      expect([...root.registry.keys()]).toEqual([a])
      expect(aCalls).toEqual([1, 1])
    } finally {
      await destroyRoot(root)
    }
  })

  test("unregisters the new component when its last fiber is disposed", async () => {
    const root = await createRoot()
    const old = () => undefined
    const next = () => undefined
    try {
      const fiber = await root.use(old)
      root.registry.replace(old, next)
      await fiber.await()
      await fiber.dispose()
      expect(root.registry.size).toBe(0)
      expect(root.registry.has(next)).toBe(false)
    } finally {
      await destroyRoot(root)
    }
  })
})
