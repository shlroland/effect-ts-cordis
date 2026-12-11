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
