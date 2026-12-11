import { expect, test } from "bun:test"
import { Effect, Option, Scheduler } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

test("disposing during dependency registration releases every service before the plugin starts", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const registry = yield* Registry.make
    const tags = Array.from({ length: 4 }, (_, i) => Plugin.service(`ticket-lifetime-${i}`)<string>())
    for (const tag of tags) yield* registry.provide(tag, "provided")

    let started = false
    const consumer = Plugin.gen(tags, function*() {
      started = true
    })
    const root = yield* Instance.use(consumer).pipe(
      Effect.provideService(Registry.Registry, registry),
      Effect.provideService(Scheduler.MaxOpsBeforeYield, 6)
    )
    const child = (yield* root.children)[0]!
    const registration = (tag: typeof tags[number]) =>
      registry.bindingForDependent(tag, Registry.DefaultRealm, child.id)
    while (Option.isNone(yield* registration(tags[0]!))) yield* Effect.yieldNow

    expect(yield* child.status).toBe("Loading")
    yield* Instance.dispose(child)
    expect(started).toBe(false)
    for (const tag of tags) {
      expect(Option.isNone(yield* registration(tag))).toBe(true)
      yield* registry.unregister(tag)
    }
    yield* Instance.dispose(root)
  }))
})
