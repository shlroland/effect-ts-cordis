import { expect, test } from "bun:test"
import { Cause, Effect, Option, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

test("a defect while rechecking an active consumer releases its dependencies and reports the cause", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const db = Plugin.service<string>("db")
      const defect = new Error("owner status failed")
      let broken = false
      let cleanups = 0
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen(Plugin.dependencies({ db }), function*($) {
          expect(yield* $.db).toBe("ready")
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              cleanups++
            })
          )
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      yield* registry.provide(db, "ready", undefined, {
        id: root.id,
        name: root.name,
        status: Effect.suspend(() => broken ? Effect.die(defect) : Effect.succeed("Active" as const))
      })
      yield* child.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.take(1), Stream.runDrain)
      broken = true
      yield* registry.notify()
      const failed = yield* child.states.pipe(Stream.filter((s) => s.status === "Failed"), Stream.runHead)
      expect(Cause.squash(Option.getOrThrow(Option.getOrThrow(failed).failure))).toBe(defect)
      expect(cleanups).toBe(1)
      expect(Option.isNone(yield* registry.bindingForDependent(db, Registry.DefaultRealm, child.id))).toBe(true)
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})
