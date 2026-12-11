/**
 * Instance.use + Events — shared hub injected at load; listeners drop with Scope.
 */
import { describe, expect, test } from "bun:test"
import { Deferred, type Duration, Effect, Ref } from "effect"
import * as Events from "../../packages/core/src/engine/Events.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

interface BusProbe {
  readonly got: Deferred.Deferred<unknown>
}

interface Emitter {
  readonly ok: true
}

const BusProbeTag = Plugin.service("bus-probe")<BusProbe>()
const EmitterTag = Plugin.service("emitter")<Emitter>()

interface AppEvents {
  readonly ready: {
    readonly payload: { readonly ok: boolean }
    readonly error: unknown
  }
  readonly tick: {
    readonly payload: undefined
    readonly error: unknown
  }
}

const ListenerLive = Plugin.effect(BusProbeTag, function*() {
  const ev = yield* Events.as<AppEvents>()
  const got = yield* Deferred.make<unknown>()
  yield* ev.on("ready", (payload) => Deferred.succeed(got, payload))
  return { got } satisfies BusProbe
})

const EmitterLive = Plugin.effect(EmitterTag, function*() {
  const ev = yield* Events.as<AppEvents>()
  yield* BusProbeTag
  yield* ev.emit("ready", { ok: true })
  return { ok: true as const } satisfies Emitter
}).pipe(Plugin.requires([BusProbeTag]))

const AppLive = EmitterLive.pipe(Plugin.provide(ListenerLive))

const withRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Registry.layer) as Effect.Effect<A, E>

const awaitStatus = (
  instance: Instance.Instance,
  want: Instance.InstanceStatus,
  within: Duration.Input = "500 millis"
) =>
  Effect.gen(function*() {
    while ((yield* instance.status) !== want) {
      yield* Effect.sleep("5 millis")
    }
  }).pipe(Effect.timeout(within))

const awaitActive = (instance: Instance.Instance) => awaitStatus(instance, "Active")

describe("Instance.use (Events)", () => {
  test("plugins share a hub: listener receives emitter payload", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const root = yield* Instance.use(AppLive, { name: "events-app" })
      const children = yield* root.children
      for (const child of children) {
        yield* awaitActive(child)
      }
      const probe = yield* registry.get(BusProbeTag)
      expect(yield* Deferred.await(probe.got)).toEqual({ ok: true })
    })))
  })

  test("closing the active Scope unregisters listeners on the shared hub", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const events = yield* Events.make<AppEvents>()
      const hits = yield* Ref.make(0)

      const ListenerOnly = Plugin.effect(BusProbeTag, function*() {
        const ev = yield* Events.as<AppEvents>()
        yield* ev.on("tick", () => Ref.update(hits, (n) => n + 1))
        const got = yield* Deferred.make<unknown>()
        return { got } satisfies BusProbe
      })

      const root = yield* Instance.use(ListenerOnly, {
        name: "listener-only",
        events: events as unknown as Events.Events
      })
      const child = (yield* root.children)[0]!
      yield* awaitActive(child)

      yield* Instance.dispose(root)
      yield* awaitStatus(child, "Disposed")

      yield* events.emit("tick", undefined)
      yield* Effect.yieldNow
      expect(yield* Ref.get(hits)).toBe(0)
    })))
  })
})
