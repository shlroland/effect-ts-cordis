/**
 * Instance.use + ServiceConfig — plugin body reads merged intercept via yield*.
 */
import { describe, expect, test } from "bun:test"
import { type Duration, Effect } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as ServiceConfig from "../../packages/core/src/engine/ServiceConfig.ts"

interface Probe {
  readonly config: MountSettings.InterceptFragment
}

const ProbeTag = Plugin.service("probe")<Probe>()

const ProbeLive = Plugin.effect(ProbeTag, function*() {
  const cfg = yield* ServiceConfig.ServiceConfig
  const config = yield* cfg.get("database")
  return { config } satisfies Probe
})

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

describe("Instance.use (ServiceConfig)", () => {
  test("plugin body sees empty config when settings have no intercepts", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const root = yield* Instance.use(ProbeLive, {
        name: "probe",
        settings: MountSettings.make()
      })
      const child = (yield* root.children)[0]!
      yield* awaitActive(child)
      expect((yield* registry.get(ProbeTag)).config).toEqual({})
    })))
  })

  test("plugin body sees merged intercept for the mount", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const settings = MountSettings.intercept(
        MountSettings.intercept(MountSettings.make(), "database", { timeout: 5 }),
        "database",
        { retries: 2 }
      )
      const root = yield* Instance.use(ProbeLive, { name: "probe", settings })
      const child = (yield* root.children)[0]!
      yield* awaitActive(child)
      expect((yield* registry.get(ProbeTag)).config).toEqual({
        timeout: 5,
        retries: 2
      })
    })))
  })

  test("sibling mounts with different intercepts see different configs", async () => {
    await Effect.runPromise(withRegistry(Effect.gen(function*() {
      const registry = yield* Registry.Registry
      const settingsA = MountSettings.intercept(MountSettings.make(), "database", { timeout: 5 })
      const settingsB = MountSettings.intercept(MountSettings.make(), "database", { timeout: 10 })

      // Isolate probe provides so two mounts do not overwrite the same DefaultRealm slot.
      const mountA = MountSettings.isolate(settingsA, "probe")
      const mountB = MountSettings.isolate(settingsB, "probe")

      const rootA = yield* Instance.use(ProbeLive, { name: "probe-a", settings: mountA })
      const rootB = yield* Instance.use(ProbeLive, { name: "probe-b", settings: mountB })
      yield* awaitActive((yield* rootA.children)[0]!)
      yield* awaitActive((yield* rootB.children)[0]!)

      const probeA = yield* registry.get(
        ProbeTag,
        MountSettings.realmFor(mountA, "probe")
      )
      const probeB = yield* registry.get(
        ProbeTag,
        MountSettings.realmFor(mountB, "probe")
      )
      expect(probeA.config).toEqual({ timeout: 5 })
      expect(probeB.config).toEqual({ timeout: 10 })
    })))
  })
})
