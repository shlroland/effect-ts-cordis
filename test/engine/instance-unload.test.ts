import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Option, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

const db = Plugin.service("db")<string>()
const waitActive = (node: Instance.Instance) =>
  node.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead)

test("a throwing Unloading tap cannot strand withdrawal or stop the next load", async () => {
  const failureFromTap = new Error("observer failed")
  const errors: Array<unknown> = []
  const logger = Logger.make(({ message }) => errors.push(message))
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const trace: Array<string> = []
      const plugin = Plugin.gen(Plugin.dependencies({ db }), function*($) {
        const value = yield* $.db
        trace.push(value)
        yield* Effect.addFinalizer(() => Effect.sync(() => trace.push("cleanup")))
      })
      const root = yield* Effect.acquireRelease(Instance.use(plugin), Instance.dispose)
      const node = (yield* root.children)[0]!
      yield* registry.provide(db, "first")
      yield* waitActive(node)
      const stop = Instance.tapStatus(node, (_, to) => {
        if (to === "Unloading") throw failureFromTap
      })
      const withdrawal = yield* Effect.forkDetach(registry.unregister(db))
      yield* Fiber.join(withdrawal).pipe(Effect.ensuring(Effect.sync(stop)))

      expect(trace).toEqual(["first", "cleanup"])
      expect(Option.isNone(yield* registry.bindingForDependent(db, Registry.DefaultRealm, node.id))).toBe(true)
      yield* registry.provide(db, "second")
      yield* waitActive(node)
      expect(trace).toEqual(["first", "cleanup", "second"])
    })).pipe(Effect.timeout("2 seconds"), Effect.provide([Registry.layer, Logger.layer([logger])]))
  )
  expect(errors.flat()).toContain(failureFromTap)
})

test("throwing Pending, Loading and Failed taps leave reload callers with the plugin's result", async () => {
  const failureFromTap = new Error("observer failed")
  const errors: Array<unknown> = []
  const logger = Logger.make(({ message }) => errors.push(message))
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const failure = new Error("load failed")
      let attempt = 0
      const plugin = Plugin.gen(function*() {
        if (++attempt === 2) return yield* Effect.fail(failure)
      })
      const root = yield* Effect.acquireRelease(Instance.use(plugin), Instance.dispose)
      const node = (yield* root.children)[0]!
      yield* waitActive(node)
      Instance.tapStatus(node, (_, to) => {
        if (to === "Pending" || to === "Loading" || to === "Failed") throw failureFromTap
      })
      const reload = node.reload.request(() => {})
      const first = yield* Effect.exit(reload)
      expect(Exit.isFailure(first) && Cause.squash(first.cause)).toBe(failure)
      expect(yield* node.status).toBe("Failed")
      yield* reload
      expect(yield* node.status).toBe("Active")
      expect(attempt).toBe(3)
    })).pipe(Effect.timeout("2 seconds"), Effect.provide([Registry.layer, Logger.layer([logger])]))
  )
  expect(errors.flat()).toContain(failureFromTap)
})

for (const reason of ["dependency loss", "load failure"] as const) {
  test(`a mount from cleanup after ${reason} cannot survive into the next load`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const registry = yield* Registry.Registry
        const late = Plugin.service("late")<string>()
        let starts = 0
        const provider = Plugin.effect(late, function*() {
          starts++
          return "late"
        })
        let attempt = 0
        const mounts: Array<Instance.Instance> = []
        const plugin = Plugin.gen(function*() {
          const parent = yield* Instance.Current
          if (++attempt === 1) {
            yield* Effect.addFinalizer(() =>
              Effect.gen(function*() {
                mounts.push(yield* Instance.use(provider, { parent }))
              })
            )
            if (reason === "load failure") return yield* Effect.fail("load failed")
          } else {
            yield* Instance.use(provider, { parent })
          }
        }).pipe(Plugin.requires(db))
        yield* registry.provide(db, "first")
        const root = yield* Effect.acquireRelease(Instance.use(plugin), Instance.dispose)
        const node = (yield* root.children)[0]!
        if (reason === "dependency loss") {
          yield* waitActive(node)
          yield* registry.unregister(db)
          yield* node.states.pipe(Stream.filter(({ waitReason }) => Option.isSome(waitReason)), Stream.runHead)
        } else {
          yield* node.states.pipe(Stream.filter(({ status }) => status === "Failed"), Stream.runHead)
        }

        expect(yield* mounts[0]!.status).toBe("Disposed")
        expect(yield* node.children).toEqual([])
        expect(starts).toBe(0)
        expect(yield* Effect.isSuccess(registry.get(late))).toBe(false)
        if (reason === "dependency loss") yield* registry.provide(db, "second")
        else yield* node.reload.request(() => {})
        yield* waitActive(node)
        const mount = (yield* node.children)[0]!
        yield* waitActive((yield* mount.children)[0]!)
        expect(yield* registry.get(late)).toBe("late")
        expect(starts).toBe(1)
      })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
    )
  })
}

test("disposing a loading plugin interrupts its work before releasing its resources", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const trace: Array<string> = []
      const plugin = Plugin.gen(function*() {
        yield* Effect.addFinalizer(() => Effect.sync(() => trace.push("release")))
        yield* Deferred.succeed(started, undefined)
        yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => trace.push("interrupt"))))
      })
      const root = yield* Instance.use(plugin)
      yield* Deferred.await(started)
      yield* Instance.dispose(root)
      expect(trace).toEqual(["interrupt", "release"])
    }).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

test("a loading plugin's interruption handler can dispose the same root", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const root = yield* Instance.make({ name: "root" })
      const started = yield* Deferred.make<void>()
      const trace: Array<string> = []
      const plugin = Plugin.gen(function*() {
        yield* Effect.addFinalizer(() => Effect.sync(() => trace.push("release")))
        yield* Deferred.succeed(started, undefined)
        yield* Effect.never.pipe(Effect.onInterrupt(() =>
          Effect.gen(function*() {
            yield* Instance.dispose(root)
            trace.push("returned")
          })
        ))
      })
      yield* Instance.use(plugin, { parent: root })
      yield* Deferred.await(started)
      const disposal = yield* Effect.forkDetach(Instance.dispose(root))
      yield* Fiber.join(disposal)
      expect(trace).toEqual(["returned", "release"])
      expect(yield* root.status).toBe("Disposed")
    }).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

test("hot unload can dispose its own root while a sibling is still mounted", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const root = yield* Instance.make({ name: "root" })
      const registry = yield* Registry.Registry
      yield* registry.provide(db, "ready")
      const plugin = Plugin.gen(function*() {
        yield* Effect.addFinalizer(() => Instance.dispose(root))
      }).pipe(Plugin.requires(db))
      const mount = yield* Instance.use(Plugin.merge(plugin, Plugin.gen(function*() {})), { parent: root })
      yield* waitActive((yield* mount.children)[0]!)
      const withdrawal = yield* Effect.forkDetach(registry.unregister(db))
      yield* Fiber.join(withdrawal)
      yield* Instance.dispose(root)
      expect(yield* root.status).toBe("Disposed")
    }).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

test("Disposed clears the missing service from state and ignores late readiness updates", async () => {
  await Effect.runPromise(
    Effect.gen(function*() {
      const plugin = Plugin.gen(function*() {}).pipe(Plugin.requires(db))
      const root = yield* Instance.use(plugin)
      const node = (yield* root.children)[0]!
      yield* node.states.pipe(Stream.filter(({ waitReason }) => Option.isSome(waitReason)), Stream.runHead)
      yield* Instance.dispose(root)
      const terminal = Option.getOrThrow(yield* Stream.runHead(node.states))
      expect(terminal.status).toBe("Disposed")
      expect(Option.isNone(terminal.waitReason)).toBe(true)
      yield* node.updateWaitReason("late readiness update")
      expect(Option.isNone(yield* node.waitReason)).toBe(true)
    }).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})

for (const missing of [false, true]) {
  test(`a throwing reload preparation fails its batch and allows the next request (missing: ${missing})`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const registry = yield* Registry.Registry
        const failure = new Error("bad config")
        let loads = 0
        const body = Plugin.gen(function*() {
          loads++
        })
        const root = yield* Effect.acquireRelease(
          Instance.use(missing ? body.pipe(Plugin.requires(db)) : body),
          Instance.dispose
        )
        const child = (yield* root.children)[0]!
        if (missing) {
          yield* child.states.pipe(Stream.filter((s) => Option.isSome(s.waitReason)), Stream.runHead)
        } else {
          yield* waitActive(child)
        }
        const first = child.reload.enqueue(() => {})
        const last = child.reload.enqueue(() => {
          throw failure
        })
        for (const request of [first, last]) {
          const exit = yield* Effect.exit(Deferred.await(request))
          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(failure)
        }
        yield* child.reload.request(() => {})
        if (missing) yield* registry.provide(db, "ready")
        yield* waitActive(child)
        expect(loads).toBe(missing ? 1 : 2)
      })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
    )
  })
}

for (const dependency of [false, true]) {
  test(`throwing Active taps do not fail the committed load (dependency: ${dependency})`, async () => {
    const logged: Array<unknown> = []
    const logger = Logger.make(({ message }) => logged.push(message))
    const failure = new Error("observer failed")
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const registry = yield* Registry.Registry
        yield* registry.provide(db, "ready")
        const body = Plugin.gen(function*() {})
        const root = yield* Effect.acquireRelease(
          Instance.use(dependency ? body.pipe(Plugin.requires(db)) : body),
          Instance.dispose
        )
        const child = (yield* root.children)[0]!
        yield* waitActive(child)
        const seen: Array<string> = []
        Instance.tapStatus(child, (_, to) => {
          if (to === "Active") throw failure
        })
        Instance.tapStatus(child, (_, to) => {
          seen.push(to)
        })
        yield* child.reload.request(() => {})
        expect(yield* child.status).toBe("Active")
        expect(seen).toContain("Active")
      })).pipe(Effect.timeout("2 seconds"), Effect.provide([Registry.layer, Logger.layer([logger])]))
    )
    expect(logged.flat()).toContain(failure)
  })
}

test("unregister inside a dependent finalizer cannot wait for that same finalizer", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      yield* registry.provide(db, "ready")
      const order: Array<string> = []
      const root = yield* Effect.acquireRelease(
        Instance.use(
          Plugin.gen(function*() {
            yield* Effect.addFinalizer(() =>
              Effect.gen(function*() {
                yield* registry.unregister(db)
                order.push("finalized")
              })
            )
          }).pipe(Plugin.requires(db))
        ),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      yield* waitActive(child)
      yield* registry.unregister(db)
      expect(order).toEqual(["finalized"])
    })).pipe(Effect.provide(Registry.layer))
  )
})

test("a failed preparation while pending cannot fail a new request queued during that preparation", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const root = yield* Effect.acquireRelease(
        Instance.use(Plugin.gen([db], function*() {
          yield* db
        })),
        Instance.dispose
      )
      const child = (yield* root.children)[0]!
      yield* child.states.pipe(Stream.filter((s) => Option.isSome(s.waitReason)), Stream.runHead)
      const failed = new Error("invalid config")
      const order: Array<string> = []
      let nested: ReturnType<typeof child.reload.enqueue> | undefined
      const first = child.reload.enqueue(() => {
        nested = child.reload.enqueue(() => {
          order.push("retry")
        })
        throw failed
      })
      const result = yield* Effect.exit(Deferred.await(first))
      expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBe(failed)
      yield* Deferred.await(nested!)
      expect(order).toEqual(["retry"])
      yield* registry.provide(db, "ok")
      yield* waitActive(child)
    })).pipe(Effect.timeout("2 seconds"), Effect.provide(Registry.layer))
  )
})
