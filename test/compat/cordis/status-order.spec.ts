import { expect, test } from "bun:test"
import { Effect } from "effect"
import { FiberState } from "../../../packages/core/src/bridge/FiberState.ts"
import * as Instance from "../../../packages/core/src/engine/Instance.ts"
import { type CompatFiber, withRoot } from "./harness.ts"

test.each(
  [
    ["Cordis", (current: CompatFiber) => current.dispose()],
    ["native", (current: CompatFiber) => Effect.runPromise(Instance.dispose(current))]
  ] as const
)("status listeners see Loading before %s disposal from another listener", async (_name, dispose) => {
  await withRoot(async (root) => {
    const handle = root.inject(["trigger"], () => {})
    const target = Object.getPrototypeOf(handle)
    const transitions: Array<[FiberState, FiberState]> = []
    let disposing: Promise<void> | undefined
    root.on("internal/status", (current: CompatFiber) => {
      if (current === target && current.state === FiberState.LOADING) disposing = dispose(current)
    })
    root.on("internal/status", (current: CompatFiber, previous: FiberState) => {
      if (current === target) transitions.push([previous, current.state])
    })

    root.provide("trigger", 1)
    await handle
    await disposing

    expect(transitions).toEqual([
      [FiberState.PENDING, FiberState.LOADING],
      [FiberState.LOADING, FiberState.DISPOSED]
    ])
  })
})

test("a prepended one-time status listener can register a listener for the next transition", async () => {
  await withRoot(async (root) => {
    const target = await root.inject(["missing"], () => {})
    const events: Array<[string, FiberState, FiberState]> = []
    root.on("internal/status", (current: CompatFiber, previous: FiberState) => {
      if (current === target) events.push(["on", previous, current.state])
    })
    root.once("internal/status", (current: CompatFiber, previous: FiberState) => {
      events.push(["once", previous, current.state])
      root.on("internal/status", (next: CompatFiber, previous: FiberState) => {
        if (next === target) events.push(["late", previous, next.state])
      })
      Effect.runSync(current.transition("Failed"))
    }, { prepend: true })

    Effect.runSync(target.transition("Loading"))

    expect(events).toEqual([
      ["once", FiberState.PENDING, FiberState.LOADING],
      ["on", FiberState.PENDING, FiberState.LOADING],
      ["on", FiberState.LOADING, FiberState.FAILED],
      ["late", FiberState.LOADING, FiberState.FAILED]
    ])
  })
})

test("registering on a closed context leaves no status listener behind", async () => {
  await withRoot(async (root) => {
    const mounted = await root.plugin(() => {})
    await mounted.dispose()
    let calls = 0
    const listener = () => {
      calls++
    }
    expect(() => mounted.ctx.on("internal/status", listener)).toThrow("inactive context")
    expect(() => mounted.ctx.once("internal/status", listener)).toThrow("inactive context")
    const other = await root.plugin(() => {})
    await root.parallel("internal/status", other, FiberState.PENDING)
    await other.dispose()
    expect(calls).toBe(0)
  })
})

for (const first of ["lifecycle", "event bus"] as const) {
  test(`a once status listener runs only once across both paths, ${first} first`, async () => {
    await withRoot(async (root) => {
      const target = await root.inject(["missing"], () => {})
      const seen: Array<FiberState> = []
      root.once("internal/status", (_current: CompatFiber, previous: FiberState) => {
        seen.push(previous)
      })
      const callbacks = () => root.events.dispatch("emit", ["internal/status", target, FiberState.ACTIVE])
      const captured = callbacks()[0]!
      const lifecycle = () => Effect.runSync(target.transition("Loading"))
      const bus = () => root.parallel("internal/status", target, FiberState.ACTIVE)
      if (first === "lifecycle") {
        lifecycle()
        await bus()
      } else {
        await bus()
        lifecycle()
      }
      await captured(target, FiberState.ACTIVE)
      expect(seen).toEqual([first === "lifecycle" ? FiberState.PENDING : FiberState.ACTIVE])
      expect(callbacks()).toHaveLength(0)
    })
  })
}

test("a prepended listener can cancel a status subscription before its captured callbacks run", async () => {
  await withRoot(async (root) => {
    const target = await root.inject(["missing"], () => {})
    let calls = 0
    const cancel = root.once("internal/status", () => {
      calls++
    })
    const [captured] = root.events.dispatch("emit", ["internal/status", target, FiberState.PENDING])
    root.once("internal/status", cancel, { prepend: true })
    Effect.runSync(target.transition("Loading"))
    await captured!(target, FiberState.PENDING)
    await root.parallel("internal/status", target, FiberState.PENDING)
    expect(calls).toBe(0)
  })
})
