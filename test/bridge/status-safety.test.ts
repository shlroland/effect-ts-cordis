import { App, Cordis, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { withRoot } from "../compat/cordis/harness.ts"

test("async status observer failures are logged once during a synchronous transition", () =>
  withRoot(async (root) => {
    const logged: Array<unknown> = []
    const failure = new Error("broken observer")
    root.logger.error = (error) => {
      logged.push(error)
    }
    root.once("internal/status", async () => {
      await Promise.resolve()
      throw failure
    })
    await root.plugin(() => {})
    await Promise.resolve()
    expect(logged).toEqual([failure])
  }))

test("an explicitly awaited status event still reports rejection to its caller", () =>
  withRoot(async (root) => {
    root.once("internal/status", async () => {
      throw new Error("explicit failure")
    })
    await expect(root.parallel("internal/status", root.fiber, 0)).rejects.toThrow("explicit failure")
  }))

test("attaching to the same launch shares one component registry and status subscription", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll())
    const first = yield* Cordis.Context.from(app)
    const second = yield* Cordis.Context.from(app)
    const calls: Array<number> = []
    first.on("internal/status", (fiber) => {
      if (fiber.id === first.fiber.id) calls.push(fiber.state)
    })
    const plugin = () => {}
    const mounted = yield* Effect.promise(async () => await first.plugin(plugin))
    expect(second.registry.get(plugin)?.fibers.has(mounted)).toBe(true)
    yield* Effect.promise(() => second.fiber.dispose())
    expect(calls).toHaveLength(2)
    expect(calls[0]).not.toBe(calls[1])
  }))))

test("an Active observer cannot undo a successful plugin or skip later listeners", () =>
  withRoot(async (root) => {
    const logged: Array<unknown> = []
    const failure = new Error("observer rejected activation")
    root.logger.error = (error) => {
      logged.push(error)
    }
    const active: Array<number> = []
    root.on("internal/status", (current: Cordis.CordisFiber) => {
      if (current.state === Cordis.FiberState.ACTIVE) throw failure
    })
    root.on("internal/status", (current: Cordis.CordisFiber) => {
      if (current.state === Cordis.FiberState.ACTIVE) active.push(current.id)
    })
    const mount = await root.plugin((ctx) => {
      ctx.provide("db", "live")
    })
    await mount.restart()
    expect(root.get("db")).toBe("live")
    expect(active).toEqual([mount.id, mount.id])
    expect(logged).toEqual([failure, failure])
  }))

test("a throwing error logger cannot strand a failed load or its next restart", () =>
  withRoot(async (root) => {
    let attempts = 0
    root.logger.error = () => {
      throw new Error("logger failed")
    }
    const mount = root.plugin(() => {
      if (++attempts === 1) throw new Error("initial failure")
    })
    await expect(mount.await()).rejects.toThrow("initial failure")
    await mount.restart()
    expect(mount.state).toBe(Cordis.FiberState.ACTIVE)
  }))
