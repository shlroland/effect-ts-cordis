import { EngineContext, Instance, Logger, Plugin, Registry } from "@etsc/core"
import { Deferred, Effect, Fiber } from "effect"
import { withRoot } from "../../test/compat/cordis/harness.ts"
import { check } from "./check.ts"

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const registry = yield* Registry.make
  const owner = yield* Effect.acquireRelease(Instance.make({ name: "owner" }), Instance.dispose)
  const db = Plugin.service("db")<string>()
  const checking = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const generation = yield* registry.provide(db, "old", undefined, {
    id: owner.id,
    name: owner.name,
    status: Effect.gen(function*() {
      yield* Deferred.succeed(checking, undefined)
      yield* Deferred.await(resume)
      return yield* owner.status
    })
  })
  const read = yield* registry.get(db, undefined, { strict: true, generation }).pipe(
    Effect.catchTag("ServiceNotFound", (error) => Effect.succeed(error._tag)),
    Effect.forkChild
  )
  yield* Deferred.await(checking)
  yield* registry.unregister(db)
  yield* owner.transition("Loading")
  yield* owner.transition("Active")
  yield* Deferred.succeed(resume, undefined)
  check("R1", "ServiceNotFound", yield* Fiber.join(read))
})))

await withRoot(async (root) => {
  const outer = root.isolate("db")
  const inner = outer.isolate("db", "blue")
  const peer = root.isolate("db", "blue")
  outer.provide("db", "outer")
  peer.provide("db", "peer")
  const before = inner.get("db")
  inner.provide("db", "inner")

  root.provide("cache", "default")
  root.isolate("cache", "blue").provide("cache", "blue")
  let inherited: unknown
  await root.inject(["cache"], async (ctx) => {
    await ctx.isolate("cache", "blue").use((child) => {
      try {
        inherited = (child as typeof child & { cache: string }).cache
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("without inject")) throw error
        inherited = "blocked"
      }
    })
  })
  check("R2", ["peer", "outer", "inner", "blocked"], [before, outer.get("db"), peer.get("db"), inherited])
})

await withRoot(async (root) => {
  const error = new Error("cycle")
  error.cause = error
  let result = "ok"
  try {
    root.logger.error(error)
  } catch (cause) {
    result = cause instanceof Error ? cause.name : String(cause)
  }
  check("R3", "ok", result)
})

Effect.runSync(Effect.gen(function*() {
  const logger = yield* Logger.make()
  const names: Array<string> = []
  const remove = yield* logger.addExporter({
    levels: { default: Logger.rank.error },
    export: (entry) => {
      names.push(entry.name)
    }
  })
  for (const name of ["app", "constructor", "toString", "__proto__"]) {
    yield* logger.write({ name, type: "debug", level: Logger.rank.debug, args: [] })
  }
  remove()
  check("R4", [], names)
}))

const context = EngineContext.intercept(EngineContext.make(), "db", { ["__proto__"]: { enabled: true } })
const config = EngineContext.resolveConfig(context, "db")
check("R5", [true, false], [Object.hasOwn(config, "__proto__"), "enabled" in config])
