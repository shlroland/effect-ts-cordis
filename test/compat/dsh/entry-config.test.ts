import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { dshSkipReason, runDshSpec } from "./dsh-host.ts"
import {
  addConsumer,
  addProvider,
  CONSUMER_TEMPLATE,
  type Expectation,
  json,
  type Steps,
  write
} from "./profile-kit.ts"

/**
 * An entry's `inject` config reaches the component it mounts, on the pinned DSH host and on this loader.
 *
 * `cordis.yml` has a provider that registers the service `foo`, and one entry, `consumer`: bundle `bundle-cfg` with
 * `inject: { foo: { a: 1 } }`. The component reads `foo`'s config through `Service.resolveIntercept`, so it sees the
 * value the entry declares:
 *
 * - `mount`: the consumer starts and reads `{ a: 1 }`. Both hosts agree.
 * - `patch`: the patch overrides the entry's inject to `{ foo: { a: 2 } }`, with a config change so the component
 *   restarts. This loader remounts the consumer with `{ a: 2 }`. DSH restarts it but reads `{ a: 1 }`, because it
 *   resolves an entry's inject only when the fiber is first created. That is a documented divergence
 *   (docs/SEMANTIC-DIVERGENCES.md), so the DSH expectation records DSH's behavior.
 */

const SCENARIO: ReadonlyArray<Expectation> = [
  { name: "mount", events: ["start:{\"a\":1}"], services: {} },
  { name: "patch", events: ["stop", "start:{\"a\":2}"], services: {} }
]

/** What DSH does at `patch`: the restart reads the inject it resolved when the fiber was created. */
const DSH_SCENARIO: ReadonlyArray<Expectation> = [
  SCENARIO[0]!,
  { name: "patch", events: ["stop", "start:{\"a\":1}"], services: {} }
]

const skip = dshSkipReason()
if (skip !== undefined) console.warn(`[entry-config] DSH side skipped: ${skip}`)

const loaderSteps = async (): Promise<Steps> => {
  // Inside the repository, so the provider module resolves `@etsc/core` the way the loader's own fixtures do.
  const home = mkdtempSync(join(import.meta.dir, ".entry-config-"))
  const dir = join(home, "profile")
  write(
    join(dir, "cordis.yml"),
    json([
      { id: "provider", name: "bundle-foo" },
      { id: "consumer", name: "bundle-cfg", inject: { foo: { a: 1 } } }
    ])
  )
  addConsumer(dir, "bundle-cfg")
  addProvider(dir, "bundle-foo")
  write(
    join(dir, "package.json"),
    json({
      name: "dsh-profile-test",
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ["bundle-cfg", "bundle-foo"] } }
    })
  )
  let overrides: ReadonlyArray<object> = []
  const writePatch = () => write(join(dir, "cordis.patch.yml"), json(overrides))
  writePatch()
  const trace: Array<string> = []
  Object.assign(globalThis, { __profileTrace: trace })
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      yield* watchProfile({
        dir,
        // Replaced by the layers the profile's own files give, on every read.
        layers: [],
        resolveBundle: (name) => join(dir, "node_modules", name),
        packageDirs: new Map(
          ["bundle-cfg", "bundle-foo"].map((name) => [name, join(dir, "node_modules", name)])
        )
      })
      // macOS FSEvents can drop a write that lands right after the watcher is ready. Give the first write a clear window.
      yield* Effect.sleep("500 millis")
      const actions: Record<string, () => void> = {
        mount: () => {},
        patch: () => {
          overrides = [{ id: "consumer", config: { v: 2 }, inject: { foo: { a: 2 } } }]
          writePatch()
        }
      }
      const steps: Steps = {}
      let cursor = 0
      for (const expected of SCENARIO) {
        const began = performance.now()
        const start = cursor
        actions[expected.name]!()
        const observe = () => trace.slice(start)
        const matches = (events: ReadonlyArray<string>) =>
          JSON.stringify([...events].sort()) === JSON.stringify([...expected.events].sort())
        while (!matches(observe())) {
          if (performance.now() - began > 5000) {
            return yield* Effect.die(
              `[loader] ${expected.name}: ${JSON.stringify(observe())} is not ${JSON.stringify(expected.events)}`
            )
          }
          yield* Effect.sleep("50 millis")
        }
        const ms = Math.round(performance.now() - began)
        // Quiet window: a trailing event after the expected state is a failure, not a pass.
        yield* Effect.sleep("300 millis")
        if (!matches(observe())) {
          return yield* Effect.die(
            `[loader] ${expected.name}: state moved after settling ${JSON.stringify(observe())}`
          )
        }
        steps[expected.name] = { events: observe(), services: {}, ms }
        cursor = trace.length
      }
      return steps
    })))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const dshSteps = (): Record<string, Steps[string] & { readonly matched: boolean }> =>
  runDshSpec<{ steps: Record<string, Steps[string] & { readonly matched: boolean }> }>("entry-config", {
    PROFILE_CONSUMER_TEMPLATE: CONSUMER_TEMPLATE,
    PROFILE_SCENARIO: JSON.stringify(DSH_SCENARIO)
  }).steps

describe("entry-level inject config reaches the component, DSH host and loader", () => {
  test("the loader gives the component the config its entry declares", async () => {
    const steps = await loaderSteps()
    for (const expected of SCENARIO) {
      expect([...steps[expected.name]!.events].sort(), expected.name).toEqual([...expected.events].sort())
    }
  }, 60_000)

  test.skipIf(skip !== undefined)("the DSH host reaches every step", () => {
    const dsh = dshSteps()
    for (const expected of DSH_SCENARIO) {
      const step = dsh[expected.name]
      console.info(`[entry-config] dsh ${expected.name}: ${step?.matched ? `${step.ms} ms` : "not reached"}`)
      expect(step?.matched, expected.name).toBe(true)
      expect([...step!.events].sort(), expected.name).toEqual([...expected.events].sort())
    }
  }, 120_000)

  test.skipIf(skip !== undefined)("the hosts agree at mount, and differ at patch as documented", async () => {
    const loader = await loaderSteps()
    const dsh = dshSteps()
    const [mount, patch] = SCENARIO as [Expectation, Expectation]
    expect(dsh.mount!.matched, mount.name).toBe(true)
    expect([...dsh.mount!.events].sort(), mount.name).toEqual([...loader.mount!.events].sort())
    expect([...loader.patch!.events].sort(), patch.name).toEqual([...patch.events].sort())
    expect([...dsh.patch!.events].sort(), patch.name).toEqual([...DSH_SCENARIO[1]!.events].sort())
    expect([...dsh.patch!.events].sort()).not.toEqual([...loader.patch!.events].sort())
  }, 180_000)
})
