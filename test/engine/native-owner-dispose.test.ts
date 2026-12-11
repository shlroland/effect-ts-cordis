import { expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

function run(dispose: (owner: Instance.Instance, registry: Registry.Registry) => Effect.Effect<void>) {
  return Effect.scoped(Effect.gen(function*() {
    const events: Array<string> = []
    const db = Plugin.service("db")<{ connect: Effect.Effect<void>; isOpen: () => boolean }>()
    const provider = Plugin.effect(db, function*() {
      const scope = yield* Effect.scope
      let open = true
      return {
        isOpen: () => open,
        connect: Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            open = false
            events.push("owner closed connection")
          })
        )
      }
    })
    const consumer = Plugin.gen(Plugin.dependencies({ db }), function*($) {
      const service = yield* $.db
      yield* service.connect
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push("consumer cleanup saw " + (service.isOpen() ? "open" : "closed"))
        })
      )
    }).pipe(Plugin.requires([db]))
    const app = yield* App.launch(Plugin.merge(provider, consumer))
    const owner = (yield* app.root.children).find((child) => child.name === "db")!
    yield* dispose(owner, app.registry)
    return events
  }))
}
for (const provideRegistry of [false, true]) {
  test(`native provider disposal drains consumers with explicit registry = ${provideRegistry}`, async () => {
    expect(
      await Effect.runPromise(run((owner, registry) =>
        provideRegistry
          ? Instance.dispose(owner).pipe(Effect.provideService(Registry.Registry, registry))
          : Instance.dispose(owner)
      ))
    ).toEqual([
      "consumer cleanup saw open",
      "owner closed connection"
    ])
  })
}

test("registering a live provider during parent cleanup drains its outside consumer", async () => {
  const events = await Effect.runPromise(run((owner) =>
    Effect.gen(function*() {
      const parent = yield* Instance.make({ name: "parent" })
      const guard = yield* Instance.make({ name: "guard", parent })
      yield* Scope.addFinalizer(guard.scope, parent.registerChild(owner))
      yield* Instance.dispose(parent)
      expect(yield* owner.status).toBe("Disposed")
      expect(yield* parent.children).toHaveLength(0)
    })
  ))
  expect(events).toEqual(["consumer cleanup saw open", "owner closed connection"])
})

test("mounting from cleanup returns a disposed handle before the plugin starts", async () => {
  let starts = 0
  const provider = Plugin.effect(Plugin.service("late")<string>(), function*() {
    starts++
    return "late"
  })

  await Effect.runPromise(
    Effect.gen(function*() {
      const parent = yield* Instance.make({ name: "parent" })
      const guard = yield* Instance.make({ name: "guard", parent })
      const registry = yield* Registry.Registry
      yield* Scope.addFinalizer(
        guard.scope,
        Effect.gen(function*() {
          const late = yield* Instance.use(provider, { parent }).pipe(
            Effect.provideService(Registry.Registry, registry)
          )
          expect(yield* late.status).toBe("Disposed")
          expect(yield* late.children).toEqual([])
        })
      )

      yield* Instance.dispose(parent)
      expect(yield* parent.children).toEqual([])
      expect(starts).toBe(0)
    }).pipe(Effect.provide(Registry.layer))
  )
})
