import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Option, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

test("a defect while rechecking an active consumer releases its dependencies and reports the cause", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const db = Plugin.service("db")<string>()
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

test("a self-interrupted readiness check releases the active consumer and can recover", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const db = Plugin.service("db")<string>()
      const loads: Array<string> = []
      let cleanups = 0
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen(Plugin.dependencies({ db }), function*($) {
          loads.push(yield* $.db)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              cleanups++
            })
          )
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      let interruptNext = false
      yield* registry.provide(db, "first", undefined, {
        id: root.id,
        name: root.name,
        status: Effect.suspend(() => {
          if (!interruptNext) return Effect.succeed("Active" as const)
          interruptNext = false
          return Effect.interrupt
        })
      })
      const active = child.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead)
      yield* active
      interruptNext = true
      yield* registry.notify()
      const failed = yield* child.states.pipe(Stream.filter((s) => s.status === "Failed"), Stream.runHead)
      expect(Cause.hasInterruptsOnly(Option.getOrThrow(Option.getOrThrow(failed).failure))).toBe(true)
      yield* registry.unregister(db)
      expect(cleanups).toBe(1)
      yield* registry.provide(db, "restored")
      yield* active
      expect(loads).toEqual(["first", "restored"])
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

test("disposal interrupts a suspended readiness check and releases the active consumer", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const db = Plugin.service("db")<string>()
      const checking = yield* Deferred.make<void>()
      let suspend = false
      let cleanups = 0
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen(Plugin.dependencies({ db }), function*() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              cleanups++
            })
          )
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      const statuses: Array<Instance.InstanceStatus> = []
      Instance.tapStatus(child, (_, to) => statuses.push(to))
      yield* registry.provide(db, "ready", undefined, {
        id: root.id,
        name: root.name,
        status: Effect.suspend(() =>
          suspend ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Effect.never)) : Effect.succeed("Active")
        )
      })
      yield* child.states.pipe(Stream.filter((s) => s.status === "Active"), Stream.runHead)
      suspend = true
      yield* registry.notify()
      yield* Deferred.await(checking)
      yield* Instance.dispose(child)
      yield* registry.unregister(db)
      expect(cleanups).toBe(1)
      expect(statuses).toEqual(["Loading", "Active", "Unloading", "Disposed"])
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})
