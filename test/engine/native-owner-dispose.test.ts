import { expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

function run(provideRegistry: boolean) {
  return Effect.scoped(Effect.gen(function*() {
    const events: Array<string> = []
    const db = Plugin.service<{ connect: Effect.Effect<void>; isOpen: () => boolean }>("db")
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
    const dispose = Instance.dispose(owner)
    yield* (provideRegistry ? dispose.pipe(Effect.provideService(Registry.Registry, app.registry)) : dispose)
    return events
  }))
}
for (const provideRegistry of [false, true]) {
  test(`native provider disposal drains consumers with explicit registry = ${provideRegistry}`, async () => {
    expect(await Effect.runPromise(run(provideRegistry))).toEqual([
      "consumer cleanup saw open",
      "owner closed connection"
    ])
  })
}
