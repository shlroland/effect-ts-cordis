/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/fiber.spec.ts
 * Compat — dispose sequence, inertia locks, and config validation.
 */
import { describe, expect, mock, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { ValidationError } from "../../../packages/core/src/bridge/internal/fiberControl.ts"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { type CompatContext, type CompatFiber, createRoot, destroyRoot } from "./harness.ts"
import { event } from "./utils.ts"

const Config = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value: { readonly ok?: boolean } | undefined) =>
      value?.ok === true
        ? { value: { ...value, resolved: true } }
        : { issues: [{ message: "not ok" }] }
  }
}

const untilState = async (fiber: { readonly state: FiberState }, state: FiberState) => {
  const deadline = Date.now() + 1000
  while (fiber.state !== state) {
    if (Date.now() > deadline) throw new Error(`state ${fiber.state}, expected ${state}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("Fiber", () => {
  test("inertia lock 1", async () => {
    const root = await createRoot()
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const stopped = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let phase = 0
    try {
      const remove = root.provide("foo", 1)
      const fiber = root.inject(["foo"], async () => {
        const current = phase
        phase += 1
        await started[current]!.promise
        return () => stopped[current]!.promise
      })
      await untilState(fiber, FiberState.LOADING)
      void remove()
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fiber.state).toBe(FiberState.LOADING)

      started[0]!.resolve()
      await untilState(fiber, FiberState.UNLOADING)
      root.provide("foo", 1)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fiber.state).toBe(FiberState.UNLOADING)

      stopped[0]!.resolve()
      await untilState(fiber, FiberState.LOADING)
      started[1]!.resolve()
      await untilState(fiber, FiberState.ACTIVE)
    } finally {
      for (const gate of [...started, ...stopped]) gate.resolve()
      await destroyRoot(root)
    }
  })

  test("inertia lock 2", async () => {
    const root = await createRoot()
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const stopped = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    let phase = 0
    try {
      const remove = root.provide("foo", 1)
      const fiber = root.inject(["foo"], async () => {
        const current = phase
        phase += 1
        await started[current]!.promise
        return () => stopped[current]!.promise
      })
      await untilState(fiber, FiberState.LOADING)
      void remove()
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(fiber.state).toBe(FiberState.LOADING)

      root.provide("foo", 2)
      started[0]!.resolve()
      await untilState(fiber, FiberState.UNLOADING)
      stopped[0]!.resolve()
      await untilState(fiber, FiberState.LOADING)
      started[1]!.resolve()
      await untilState(fiber, FiberState.ACTIVE)
      expect((fiber.ctx as unknown as { foo: number }).foo).toBe(2)
    } finally {
      for (const gate of [...started, ...stopped]) gate.resolve()
      await destroyRoot(root)
    }
  })

  test("inertia lock 3", async () => {
    const root = await createRoot()
    const started = Promise.withResolvers<void>()
    const stopped = Promise.withResolvers<void>()
    try {
      class Foo extends Service {
        constructor(ctx: CompatContext) {
          super(ctx, "foo")
        }
      }
      const provider = await root.use(Foo)
      const fiber = root.inject(["foo"], async () => {
        await started.promise
        return () => stopped.promise
      })
      await untilState(fiber, FiberState.LOADING)
      started.resolve()
      await untilState(fiber, FiberState.ACTIVE)

      let disposed = false
      const disposing = provider.dispose().then(() => {
        disposed = true
      })
      await untilState(fiber, FiberState.UNLOADING)
      expect(disposed).toBe(false)
      stopped.resolve()
      await disposing
      expect(fiber.state).toBe(FiberState.PENDING)
    } finally {
      await destroyRoot(root)
    }
  })

  test("component error", async () => {
    const root = await createRoot()
    const callback = mock(() => undefined)
    const error = mock(() => undefined)
    root.logger.error = error
    const apply = mock((ctx: CompatContext, config: { foo?: boolean } | undefined) => {
      ctx.on(event, callback)
      if (!config?.foo) throw new Error("component error")
    })
    try {
      const fiber1 = root.use(apply)
      const fiber2 = root.use(apply, { foo: true })
      await expect(fiber1.await()).rejects.toThrow("component error")
      await fiber2.await()
      expect(fiber1.state).toBe(FiberState.FAILED)
      expect(fiber2.state).toBe(FiberState.ACTIVE)
      expect(error.mock.calls).toHaveLength(1)

      root.emit(event)
      expect(callback.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("failed fiber does not re-enter on dependency refresh", async () => {
    const root = await createRoot()
    try {
      const apply = mock(() => {
        throw new Error("boom")
      })
      const dispose = root.provide("foo", 1)
      const fiber = root.inject(["foo"], apply as any)
      await expect(fiber.await()).rejects.toThrow("boom")
      expect(fiber.state).toBe(FiberState.FAILED)

      await Promise.resolve(dispose())
      root.provide("foo", 2)
      await new Promise((r) => setTimeout(r, 30))

      expect(apply.mock.calls).toHaveLength(1)
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("update recovers a failed fiber", async () => {
    const root = await createRoot()
    try {
      const apply = mock(() => {
        throw new Error("boom")
      })
      root.provide("foo", 1)
      const fiber = root.inject(["foo"], apply as any)
      await expect(fiber.await()).rejects.toThrow("boom")
      expect(fiber.state).toBe(FiberState.FAILED)

      apply.mockImplementationOnce((() => {}) as typeof apply)
      await fiber.update(undefined)
      await expect(fiber.await()).resolves.toBeDefined()
      expect(apply.mock.calls).toHaveLength(2)
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      await destroyRoot(root)
    }
  })

  test("update waits for asynchronous recovery", async () => {
    const root = await createRoot()
    const { promise, resolve } = Promise.withResolvers<void>()
    root.logger.error = mock(() => undefined)
    const fiber = root.use(async (_ctx: CompatContext, config: { fixed: boolean }) => {
      if (!config.fixed) throw new Error("boom")
      await promise
    }, { fixed: false }) as CompatFiber
    try {
      await expect(fiber.await()).rejects.toThrow("boom")

      const settled = mock(() => undefined)
      const task = Promise.resolve(fiber.update({ fixed: true })).then(settled)
      await new Promise((done) => setTimeout(done, 30))
      expect(settled.mock.calls).toHaveLength(0)
      resolve()
      await task
      expect(fiber.state).toBe(FiberState.ACTIVE)
    } finally {
      resolve()
      await destroyRoot(root)
    }
  })

  test("update surfaces a failed recovery to its caller", async () => {
    const root = await createRoot()
    try {
      const fiber = root.use((_ctx: unknown, config: { message: string }) => {
        throw new Error(config.message)
      }, { message: "initial failure" }) as CompatFiber
      await expect(fiber.await()).rejects.toThrow("initial failure")

      await expect(fiber.update({ message: "retry failure" })).rejects.toThrow("retry failure")
      await expect(fiber.await()).rejects.toThrow("retry failure")
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("update surfaces a failed reload to its caller", async () => {
    const root = await createRoot()
    try {
      const apply = mock(() => undefined)
      const fiber = await root.use(apply as any) as CompatFiber
      await fiber.await()
      apply.mockImplementationOnce(() => {
        throw new Error("boom")
      })
      await expect(fiber.update({})).rejects.toThrow("boom")
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("update does not leak a dropped failure", async () => {
    const root = await createRoot()
    try {
      const apply = mock(() => undefined)
      const fiber = await root.use(apply as any) as CompatFiber
      await fiber.await()
      apply.mockImplementationOnce(() => {
        throw new Error("boom")
      })
      fiber.update({})
      await new Promise((r) => setTimeout(r, 20))
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("dispose error", async () => {
    const root = await createRoot()
    const error = mock(() => undefined)
    root.logger.error = error
    const dispose = mock(() => {
      throw new Error("test")
    })
    try {
      const fiber = await root.use((ctx: CompatContext) => {
        ctx.effect(() => dispose)
      }) as CompatFiber
      expect(dispose.mock.calls).toHaveLength(0)
      await expect(fiber.dispose()).resolves.toBeUndefined()
      expect(dispose.mock.calls).toHaveLength(1)
      expect(error.mock.calls).toHaveLength(1)
    } finally {
      await destroyRoot(root)
    }
  })

  test("settles a pending fiber to DISPOSED on dispose", async () => {
    const root = await createRoot()
    try {
      const fiber = root.inject(["never-provided"], () => {})
      await fiber.await()
      const target = Object.getPrototypeOf(fiber)
      const transitions: Array<[FiberState, FiberState]> = []
      const off = root.on("internal/status" as any, (current: CompatFiber, oldState: FiberState) => {
        if (current === target) {
          transitions.push([oldState, current.state])
        }
      })

      try {
        expect(fiber.state).toBe(FiberState.PENDING)

        await fiber.dispose()

        expect((fiber as any).uid).toBe(null)
        expect(fiber.inertia).toBeUndefined()
        expect(fiber.state).toBe(FiberState.DISPOSED)
        expect(transitions).toEqual([
          [FiberState.PENDING, FiberState.DISPOSED]
        ])
      } finally {
        off()
      }
    } finally {
      await destroyRoot(root)
    }
  })

  test("settles a failed fiber to DISPOSED on dispose", async () => {
    const root = await createRoot()
    try {
      const fiber = root.use(
        (() => {
          throw new Error("boom")
        }) as any
      ) as CompatFiber

      await expect(fiber.await()).rejects.toThrow("boom")
      expect(fiber.state).toBe(FiberState.FAILED)

      const target = Object.getPrototypeOf(fiber)
      const transitions: Array<[FiberState, FiberState]> = []
      const off = root.on("internal/status" as any, (current: CompatFiber, oldState: FiberState) => {
        if (current === target) {
          transitions.push([oldState, current.state])
        }
      })

      try {
        await fiber.dispose()

        expect((fiber as any).uid).toBe(null)
        expect(fiber.inertia).toBeUndefined()
        expect(fiber.state).toBe(FiberState.DISPOSED)
        expect(transitions).toEqual([
          [FiberState.FAILED, FiberState.DISPOSED]
        ])
      } finally {
        off()
      }
    } finally {
      await destroyRoot(root)
    }
  })

  test("keeps the active dispose sequence stable", async () => {
    const root = await createRoot()
    try {
      const fiber = root.use(() => {})
      await fiber.await()

      const target = Object.getPrototypeOf(fiber)
      const transitions: Array<[FiberState, FiberState]> = []
      const off = root.on("internal/status" as any, (current: CompatFiber, oldState: FiberState) => {
        if (current === target) {
          transitions.push([oldState, current.state])
        }
      })

      try {
        await fiber.dispose()

        expect((fiber as any).uid).toBe(null)
        expect(fiber.inertia).toBeUndefined()
        expect(fiber.state).toBe(FiberState.DISPOSED)
        expect(transitions).toEqual([
          [FiberState.ACTIVE, FiberState.UNLOADING],
          [FiberState.UNLOADING, FiberState.DISPOSED]
        ])
      } finally {
        off()
      }
    } finally {
      await destroyRoot(root)
    }
  })

  test("update config on wrapped fiber", async () => {
    const root = await createRoot()
    try {
      const callback = mock((_ctx: unknown, _config: unknown) => undefined)
      const fiber = await root.use(callback as any, { msg: "hello" }) as CompatFiber
      await fiber.await()
      expect(callback.mock.calls).toHaveLength(1)
      expect(callback.mock.calls[0]![1]).toEqual({ msg: "hello" })

      await fiber.update({ msg: "world" })
      await fiber.await()
      expect(callback.mock.calls).toHaveLength(2)
      expect(callback.mock.calls[1]![1]).toEqual({ msg: "world" })

      await fiber.update({ msg: "!!!" })
      await fiber.await()
      expect(callback.mock.calls).toHaveLength(3)
      expect(callback.mock.calls[2]![1]).toEqual({ msg: "!!!" })
    } finally {
      await destroyRoot(root)
    }
  })

  test("restart wrapped fiber", async () => {
    const root = await createRoot()
    try {
      const callback = mock(() => undefined)
      const fiber = root.use(callback as any)

      await fiber.await()
      await fiber.restart()

      expect(callback.mock.calls).toHaveLength(2)
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(Object.hasOwn(fiber, "state")).toBe(false)
      expect(Object.hasOwn(fiber, "inertia")).toBe(false)
    } finally {
      await destroyRoot(root)
    }
  })

  test("tags a failed plugin entry with its original cause", async () => {
    const root = await createRoot()
    try {
      const boom = new Error("boom")
      const fiber = root.use(() => {
        throw boom
      }) as CompatFiber
      const error = await fiber.await().then(() => {
        throw new Error("expected plugin entry failure")
      }, (reason: unknown) => reason)
      expect(error).toMatchObject({
        _tag: "PluginEntryFailed",
        message: "boom",
        cause: boom
      })
    } finally {
      await destroyRoot(root)
    }
  })

  test("tags a rejected plugin entry with its original cause", async () => {
    const root = await createRoot()
    try {
      const boom = new Error("async boom")
      const fiber = root.use(async () => {
        throw boom
      }) as CompatFiber
      const error = await fiber.await().then(() => {
        throw new Error("expected plugin entry failure")
      }, (reason: unknown) => reason)
      expect(error).toMatchObject({
        _tag: "PluginEntryFailed",
        message: "async boom",
        cause: boom
      })
    } finally {
      await destroyRoot(root)
    }
  })

  test("serializes overlapping updates on one instance", async () => {
    const root = await createRoot()
    let releaseA = () => {}
    let releaseB = () => {}
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve
    })
    const waitUntil = async (ready: () => boolean) => {
      const started = Date.now()
      while (!ready()) {
        if (Date.now() - started > 2000) {
          throw new Error("timed out waiting for overlapping update")
        }
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    try {
      let inFlight = 0
      let peak = 0
      const seen: Array<string> = []
      const fiber = await root.use(async (_ctx: unknown, config: { readonly id: string }) => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        seen.push(config.id)
        try {
          if (config.id === "A") {
            await gateA
          }
          if (config.id === "B") {
            await gateB
          }
        } finally {
          inFlight -= 1
        }
      }, { id: "init" }) as CompatFiber & { readonly config: { readonly id: string } }
      await fiber.await()
      peak = 0

      const updateA = Promise.resolve(fiber.update({ id: "A" }))
      await waitUntil(() => inFlight === 1 && seen.at(-1) === "A")
      const updateB = Promise.resolve(fiber.update({ id: "B" }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(seen).toEqual(["init", "A"])
      expect(inFlight).toBe(1)
      expect(peak).toBe(1)
      const inertia = fiber.inertia
      expect(inertia).toBeDefined()
      expect(fiber.inertia).toBe(inertia)

      let awaitSettled = false
      const pendingAwait = fiber.await().then(() => {
        awaitSettled = true
      })
      let inertiaSettled = false
      const pendingInertia = inertia?.then(() => {
        inertiaSettled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(awaitSettled).toBe(false)

      let updateASettled = false
      void updateA.then(() => {
        updateASettled = true
      })
      releaseA()
      await waitUntil(() => seen.includes("B"))
      expect(seen).toEqual(["init", "A", "B"])
      expect(inFlight).toBe(1)
      expect(peak).toBe(1)
      expect(updateASettled).toBe(false)
      expect(awaitSettled).toBe(false)
      expect(inertiaSettled).toBe(false)
      expect(fiber.inertia).toBeDefined()

      releaseB()
      await updateA
      await updateB
      await pendingAwait
      await pendingInertia
      expect(awaitSettled).toBe(true)
      expect(inertiaSettled).toBe(true)
      expect(fiber.config).toEqual({ id: "B" })
      expect(peak).toBe(1)
      expect(fiber.inertia).toBeUndefined()
    } finally {
      releaseA()
      releaseB()
      await destroyRoot(root)
    }
  })

  test("update config while injected service reloads", async () => {
    const applied: Array<[number, string]> = []

    class Provider extends Service {
      value: number

      constructor(ctx: CompatContext, config: { value: number }) {
        super(ctx, "provider")
        this.value = config.value
      }
    }

    const Consumer = {
      inject: ["provider"],
      apply(ctx: CompatContext, config: { mode: string }) {
        applied.push([(ctx as CompatContext & { provider: { value: number } }).provider.value, config.mode])
      }
    }

    const root = await createRoot()
    try {
      const provider = root.use(Provider, { value: 1 }) as CompatFiber
      const consumer = root.use(Consumer, { mode: "old" }) as CompatFiber
      await provider
      await consumer

      provider.update({ value: 2 })
      consumer.update({ mode: "new" })
      await Promise.all([provider.await(), consumer.await()])

      const base = Object.getPrototypeOf(consumer) as CompatFiber
      expect(applied).toEqual([
        [1, "old"],
        [2, "new"]
      ])
      expect(consumer.config).toEqual(base.config)
      expect(consumer.state).toEqual(base.state)
      expect(consumer.state).toBe(FiberState.ACTIVE)
      expect(Object.hasOwn(consumer, "config")).toBe(false)
      expect(Object.hasOwn(consumer, "state")).toBe(false)
      expect(Object.hasOwn(consumer, "inertia")).toBe(false)
    } finally {
      await destroyRoot(root)
    }
  })

  test("fail on first load", async () => {
    const root = await createRoot()
    const apply = mock(() => undefined)
    try {
      const fiber = root.use({ apply, Config }, { ok: false }) as CompatFiber
      await expect(fiber.await()).rejects.toThrow("invalid config")
      expect(apply.mock.calls).toHaveLength(0)
      expect(fiber.state).toBe(FiberState.FAILED)
    } finally {
      await destroyRoot(root)
    }
  })

  test("keep a running component on update", async () => {
    const root = await createRoot()
    const apply = mock(() => undefined)
    try {
      const fiber = root.use({ apply, Config }, { ok: true }) as CompatFiber
      await fiber.await()
      expect(apply.mock.calls).toHaveLength(1)

      expect(() => fiber.update({ ok: false })).toThrow("invalid config")

      expect(apply.mock.calls).toHaveLength(1)
      expect(fiber.state).toBe(FiberState.ACTIVE)
      expect(fiber.config).toEqual({ ok: true })
    } finally {
      await destroyRoot(root)
    }
  })

  test("keep the issues and their paths", () => {
    const issues = [
      { message: "not a number", path: [{ key: "items" }, 0] },
      { message: "required", path: [] }
    ]
    const error = new ValidationError(issues)
    expect(error.issues).toBe(issues)
    expect(ValidationError.is(error)).toBe(true)
    expect(ValidationError.is(new TypeError())).toBe(false)
    expect(error.message).toBe("invalid config:\n  - not a number (at items.0)\n  - required")
  })

  test("pass the resolved config to listeners", async () => {
    const root = await createRoot()
    const received: Array<unknown> = []
    const applied: Array<unknown> = []
    try {
      const fiber = root.use(
        {
          Config,
          apply(_ctx: CompatContext, config: unknown) {
            applied.push(config)
            _ctx.on("internal/update", (config: unknown, next: () => unknown) => {
              received.push(config)
              return next()
            })
          }
        },
        { ok: true }
      ) as CompatFiber
      await fiber.await()
      expect(applied).toEqual([{ ok: true, resolved: true }])

      await fiber.update({ ok: true, extra: 1 })

      expect(received).toEqual([{ ok: true, extra: 1, resolved: true }])
      expect(fiber.config).toEqual({ ok: true, extra: 1 })
    } finally {
      await destroyRoot(root)
    }
  })

  test("keep the source config when a listener handles the update", async () => {
    const root = await createRoot()
    const received: Array<unknown> = []
    const applied: Array<unknown> = []
    try {
      const fiber = await root.use(
        {
          Config,
          apply(ctx: CompatContext, config: unknown) {
            applied.push(config)
            ctx.on("internal/update", (config: unknown) => {
              received.push(config)
            })
          }
        },
        { ok: true }
      ) as CompatFiber

      const source = { ok: true, extra: 1 }
      await fiber.update(source)
      expect(received).toEqual([{ ok: true, extra: 1, resolved: true }])
      expect(applied).toHaveLength(1)
      expect(fiber.config).toBe(source)

      await fiber.restart()
      expect(applied).toEqual([
        { ok: true, resolved: true },
        { ok: true, extra: 1, resolved: true }
      ])
    } finally {
      await destroyRoot(root)
    }
  })

  test("leaves a disposer to the fiber that takes it over", async () => {
    const root = await createRoot()
    const disposed: Array<string> = []
    try {
      const source = await root.use(() => undefined)
      const target = await root.use(() => undefined)
      const child = source.ctx.effect(() => () => {
        disposed.push("child")
      })
      expect(source.leak(child)).toBe(true)
      target.ctx.effect(() => child)
      await source.dispose()
      expect(disposed).toEqual([])
      await target.dispose()
      expect(disposed).toEqual(["child"])
    } finally {
      await destroyRoot(root)
    }
  })

  test("does not leak a disposer of another fiber", async () => {
    const root = await createRoot()
    const disposed: Array<string> = []
    try {
      const source = await root.use(() => undefined)
      const other = await root.use(() => undefined)
      const child = source.ctx.effect(() => () => {
        disposed.push("child")
      })
      expect(other.leak(child)).toBe(false)
      await source.dispose()
      expect(disposed).toEqual(["child"])
    } finally {
      await destroyRoot(root)
    }
  })
})
