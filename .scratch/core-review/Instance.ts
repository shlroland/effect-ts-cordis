import { Instance, Plugin, Registry } from "@etsc/core"
import { Deferred, Effect, Fiber, Option, Stream } from "effect"
import { check } from "./check.ts"

const db = Plugin.service("db")<string>()
const waitActive = (node: Instance.Instance) =>
  node.states.pipe(Stream.filter(({ status }) => status === "Active"), Stream.runHead, Effect.timeout(1000))
const waitMissing = (node: Instance.Instance) =>
  node.states.pipe(
    Stream.filter(({ status, waitReason }) => status === "Pending" && Option.isSome(waitReason)),
    Stream.runHead,
    Effect.timeout(1000)
  )

await Effect.runPromise(
  Effect.gen(function*() {
    const registry = yield* Registry.Registry
    let cleanups = 0
    const consumer = Plugin.gen(function*() {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          cleanups++
        })
      )
    }).pipe(Plugin.requires(db))
    yield* registry.provide(db, "db")
    const root = yield* Instance.use(consumer)
    const node = (yield* root.children)[0]!
    yield* waitActive(node)
    const stop = Instance.tapStatus(node, (_, to) => {
      if (to === "Unloading") throw new Error("status observer failed")
    })
    const withdrawal = yield* Effect.forkDetach(registry.unregister(db))
    const finished = yield* Fiber.await(withdrawal).pipe(Effect.timeoutOption(150))
    const observed = { withdrawalCompleted: Option.isSome(finished), cleanups }
    stop()
    yield* Instance.dispose(root)
    yield* Fiber.join(withdrawal).pipe(Effect.timeout(1000))
    check("L1", { withdrawalCompleted: true, cleanups: 1 }, observed)
  }).pipe(Effect.provide(Registry.layer))
)

await Effect.runPromise(
  Effect.gen(function*() {
    const registry = yield* Registry.Registry
    const late = Plugin.service("late")<string>()
    let starts = 0
    const provider = Plugin.effect(late, function*() {
      starts++
      return "late"
    })
    const parent = Plugin.gen(function*() {
      const self = yield* Instance.Current
      yield* Effect.addFinalizer(() => Instance.use(provider, { parent: self }).pipe(Effect.asVoid))
    }).pipe(Plugin.requires(db))
    yield* registry.provide(db, "db")
    const root = yield* Instance.use(parent)
    const node = (yield* root.children)[0]!
    yield* waitActive(node)
    yield* registry.unregister(db)
    yield* waitMissing(node)
    const nested = yield* node.children
    for (const mount of nested) {
      for (const child of yield* mount.children) yield* waitActive(child)
    }
    const observed = { starts, children: nested.length, published: yield* Effect.isSuccess(registry.get(late)) }
    yield* Instance.dispose(root)
    check("L2", { starts: 0, children: 0, published: false }, observed)
  }).pipe(Effect.provide(Registry.layer))
)

await Effect.runPromise(
  Effect.gen(function*() {
    const trace: Array<string> = []
    const gate = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    const consumer = Plugin.gen(function*() {
      yield* Effect.addFinalizer(() =>
        Effect.gen(function*() {
          trace.push("release")
          yield* Deferred.succeed(gate, undefined)
          yield* Effect.sleep(10)
        })
      )
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(gate)
      trace.push("use")
    })
    const root = yield* Instance.use(consumer)
    yield* Deferred.await(started).pipe(Effect.timeout(1000))
    yield* Instance.dispose(root)
    check("L3", ["release"], trace)
  }).pipe(Effect.provide(Registry.layer))
)

await Effect.runPromise(
  Effect.gen(function*() {
    const consumer = Plugin.gen(function*() {}).pipe(Plugin.requires(db))
    const root = yield* Instance.use(consumer)
    const node = (yield* root.children)[0]!
    yield* waitMissing(node)
    yield* Instance.dispose(root)
    check("L4", null, Option.getOrNull(yield* node.waitReason))
  }).pipe(Effect.provide(Registry.layer))
)
