/**
 * Upstream: cordiverse/cordis@bea04de packages/core/tests/fiber.spec.ts
 * Compat — H1 unlocks dispose status sequence; rest stays skipped.
 */
import { describe, expect, mock, test } from "bun:test"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import { type CompatFiber, createRoot, destroyRoot } from "./harness.ts"

describe("Fiber", () => {
  test.skip("inertia lock 1 — needs FiberState surface + update/restart + fake-timer inertia harness", () => undefined)

  test.skip("inertia lock 2 — needs FiberState surface + update/restart + fake-timer inertia harness", () => undefined)

  test.skip("inertia lock 3 — needs FiberState surface + update/restart + fake-timer inertia harness", () => undefined)

  test.skip("component error — needs FiberState surface + update/restart + fake-timer inertia harness", () => undefined)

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

  test.skip("update waits for asynchronous recovery — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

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

  test.skip("dispose error — needs FiberState surface + update/restart + fake-timer inertia harness", () => undefined)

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

  test.skip("update config while injected service reloads — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("fail on first load — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("keep a running component on update — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("keep the issues and their paths — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("pass the resolved config to listeners — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("keep the source config when a listener handles the update — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("leaves a disposer to the fiber that takes it over — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)

  test.skip("does not leak a disposer of another fiber — needs FiberState surface + update/restart + fake-timer inertia harness", () =>
    undefined)
})
