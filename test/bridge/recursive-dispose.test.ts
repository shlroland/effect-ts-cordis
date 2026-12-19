import { Cordis } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Scope } from "effect"

for (const first of ["root", "plugin", "manual disposer"] as const) {
  test(`recursive async Cordis cleanup leaves outside callers waiting (${first} first)`, async () => {
    const ctx = new Cordis.Context()
    const parent = first === "plugin" ? await ctx.plugin(() => {}) : ctx.fiber
    const entered = Promise.withResolvers<void>()
    const recurse = Promise.withResolvers<void>()
    const returned = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let cleanups = 0
    let disposeChildEffect!: () => void | PromiseLike<void>
    const failure = new Error("parent cleanup failed")
    Effect.runSync(Scope.addFinalizer(parent.scope, Effect.die(failure)))
    await parent.ctx.plugin((child) => {
      disposeChildEffect = child.effect(() => async () => {
        cleanups++
        entered.resolve()
        await recurse.promise
        await parent.dispose()
        returned.resolve()
        await release.promise
      })
    })

    let settled = 0
    const observe = () =>
      parent.dispose().then(() => undefined, (error: unknown) => error).finally(() => {
        settled++
      })
    const manual = first === "manual disposer" ? disposeChildEffect() : undefined
    if (first === "manual disposer") await entered.promise
    const outside = observe()
    await entered.promise
    const second = observe()
    recurse.resolve()
    await returned.promise
    const settledBeforeRelease = settled
    release.resolve()

    expect(await Promise.all([outside, second])).toEqual([failure, failure])
    await manual
    expect(settledBeforeRelease).toBe(0)
    expect(cleanups).toBe(1)
    if (first === "plugin") await ctx.fiber.dispose()
  })
}

test("work started by a finished disposer observes the full root disposal", async () => {
  const ctx = new Cordis.Context()
  const start = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<{ result: Promise<unknown> }>()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const failure = new Error("root cleanup failed")
  Effect.runSync(Scope.addFinalizer(ctx.fiber.scope, Effect.die(failure)))

  const finishEarly = ctx.effect(() => () => {
    void start.promise.then(() => {
      requested.resolve({ result: ctx.fiber.dispose().catch((error: unknown) => error) })
    })
  })
  await finishEarly()
  ctx.effect(() => async () => {
    entered.resolve()
    await release.promise
  })
  const outer = ctx.fiber.dispose().catch((error: unknown) => error)
  await entered.promise
  start.resolve()
  const { result } = await requested.promise
  release.resolve()
  expect(await outer).toBe(failure)
  expect(await result).toBe(failure)
})

test("a dependent can request its provider's disposal while outside callers still wait", async () => {
  const root = new Cordis.Context()
  const timeline: Array<string> = []
  const returned = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const provider = await root.plugin((ctx) => {
    ctx.provide("db", "available")
    return () => {
      timeline.push("provider")
    }
  })
  await root.inject(["db"], (ctx) => async () => {
    await provider.dispose()
    timeline.push(String(ctx.get("db")))
    returned.resolve()
    await release.promise
    timeline.push("consumer")
  })
  const closing = root.fiber.dispose()
  await returned.promise
  const outside = provider.dispose().then(() => timeline.push("outside"))
  await Bun.sleep(0)
  expect(timeline).toEqual(["available"])
  release.resolve()
  await Promise.all([closing, outside])
  expect(timeline).toEqual(["available", "consumer", "provider", "outside"])
})
