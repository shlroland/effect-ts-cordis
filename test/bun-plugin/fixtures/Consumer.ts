import { Plugin } from "@etsc/bun-plugin/auto"
import { Events, Instance, Registry } from "@etsc/core"
import { Effect, Option, Stream } from "effect"
import assert from "node:assert/strict"
import { readStore, Store } from "./Store.ts"

export const View = Plugin.service("fixture/view")<string>()
const history: Array<string> = []
export const consumer = Plugin.effect(View, function*() {
  history.push("setup")
  yield* Events.Events
  const store = yield* readStore()
  yield* Effect.addFinalizer(() => Effect.sync(() => history.push(`close ${store}`)))
  return store
})

if (import.meta.main) {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const root = yield* Effect.acquireRelease(Instance.use(consumer), Instance.dispose)
      const child = (yield* root.children)[0]!
      const pending = child.states.pipe(
        Stream.filter((s) => s.status === "Pending" && Option.isSome(s.waitReason)),
        Stream.runHead
      )
      const active = child.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead)
      yield* pending
      assert.deepEqual(history, [])
      yield* registry.provide(Store, "v1")
      yield* active
      assert.equal(yield* registry.get(View), "v1")
      yield* registry.unregister(Store)
      assert.deepEqual(history, ["setup", "close v1"])
      yield* pending
      yield* registry.provide(Store, "v2")
      yield* active
      assert.equal(yield* registry.get(View), "v2")
    })).pipe(Effect.timeout("3 seconds"), Effect.provide(Registry.layer))
  )
  assert.deepEqual(history, ["setup", "close v1", "setup", "close v2"])
  process.stdout.write("consumer lifecycle verified\n")
}
