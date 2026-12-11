import { expect, test } from "bun:test"
import { Cause, Effect, Option, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

test("a missing dependency can become faulty, report its cause, and recover", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const db = Plugin.service("db")<string>()
      const registry = yield* Registry.Registry
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen([db], function*() {
          yield* db
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      const pending = yield* child.states.pipe(
        Stream.filter((state) => Option.isSome(state.waitReason)),
        Stream.runHead,
        Effect.map(Option.getOrThrow)
      )
      expect(pending.status).toBe("Pending")
      expect(Option.getOrNull(pending.waitReason)).toBe("waiting for service db")

      const defect = new Error("status exploded")
      yield* registry.provide(db, "broken", undefined, { id: root.id, name: root.name, status: Effect.die(defect) })
      const failed = yield* child.states.pipe(
        Stream.filter((state) => state.status === "Failed"),
        Stream.runHead,
        Effect.map(Option.getOrThrow)
      )
      expect(Option.isNone(failed.waitReason)).toBe(true)
      expect(Cause.squash(Option.getOrThrow(failed.failure))).toBe(defect)

      yield* registry.provide(db, "ready", undefined, {
        id: root.id,
        name: root.name,
        status: Effect.succeed("Active")
      })
      yield* child.states.pipe(Stream.filter((state) => state.status === "Active"), Stream.take(1), Stream.runDrain)
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

test("snapshot admission reports an owner status defect before running the plugin", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const db = Plugin.service("snapshot-db")<string>()
      const registry = yield* Registry.Registry
      let loads = 0
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen([db], function*() {
          yield* db
          loads++
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      const defect = new Error("snapshot owner failed")
      let injected = false
      yield* registry.provide(db, "ready", undefined, {
        id: root.id,
        name: root.name,
        status: Effect.gen(function*() {
          if (!injected && (yield* child.status) === "Loading") {
            injected = true
            return yield* Effect.die(defect)
          }
          return "Active" as const
        })
      })
      const settled = yield* child.states.pipe(
        Stream.filter((state) => state.status === "Failed" || state.status === "Active"),
        Stream.runHead,
        Effect.map(Option.getOrThrow)
      )
      expect(settled.status).toBe("Failed")
      expect(Cause.squash(Option.getOrThrow(settled.failure))).toBe(defect)
      expect(loads).toBe(0)
      expect(Option.isNone(yield* registry.bindingForDependent(db, Registry.DefaultRealm, child.id))).toBe(true)
      yield* registry.notify()
      yield* child.states.pipe(Stream.filter((state) => state.status === "Active"), Stream.runHead)
      expect(loads).toBe(1)
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})
