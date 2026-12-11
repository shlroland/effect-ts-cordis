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
