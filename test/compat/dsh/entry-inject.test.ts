import { Cordis } from "@etsc/core"
import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Ref } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dshSkipReason, runDshSpec } from "./dsh-host.ts"
import {
  addBundle,
  type Expectation,
  json,
  type Observed,
  runSteps,
  type Steps,
  TEMPLATE,
  TIMEOUT_MS,
  write
} from "./profile-kit.ts"

/**
 * Entry-level `inject` on a DSH `apply` component, on the pinned DSH host and on this loader.
 *
 * `cordis.yml` has one entry, `gated`: bundle `bundle-c` with `inject: ["probe-late"]`. It must not start until some
 * plugin provides `probe-late`. Bundle `bundle-b` provides it, and only while the manifest lists `b`:
 *
 * - `mount`: the manifest lists `a` and `c`. `gated` is held, since nothing provides `probe-late`.
 * - `provide`: the manifest adds `b`. `probe-late` appears, and `gated` starts with it.
 * - `withdraw`: the manifest drops `b`. `probe-late` goes away and `gated` stops with it.
 * - `restore`: the manifest lists `b` again. `gated` starts again.
 * - `patch`: the profile patch changes `b`'s value. `b` restarts, and `gated` restarts after it.
 */

const SERVICES = ["a", "c", "g", "late"] as const
const SCENARIO: ReadonlyArray<Expectation> = [
  {
    name: "mount",
    events: ["start:probe-a=base-a", "start:probe-c=base-c"],
    services: { a: "base-a", c: "base-c", g: null, late: null }
  },
  {
    name: "provide",
    events: ["start:probe-late=late", "start:probe-g=gated"],
    services: { a: "base-a", c: "base-c", g: "gated", late: "late" }
  },
  {
    name: "withdraw",
    events: ["stop:probe-late", "stop:probe-g"],
    services: { a: "base-a", c: "base-c", g: null, late: null }
  },
  {
    name: "restore",
    events: ["start:probe-late=late", "start:probe-g=gated"],
    services: { a: "base-a", c: "base-c", g: "gated", late: "late" }
  },
  {
    name: "patch",
    events: ["stop:probe-late", "start:probe-late=late2", "stop:probe-g", "start:probe-g=gated"],
    services: { a: "base-a", c: "base-c", g: "gated", late: "late2" }
  }
]

const skip = dshSkipReason()
if (skip !== undefined) console.warn(`[entry-inject] DSH side skipped: ${skip}`)

const loaderSteps = async (): Promise<Steps> => {
  const home = mkdtempSync(join(tmpdir(), "entry-inject-loader-"))
  const dir = join(home, "profile")
  const baseFile = join(dir, "cordis.yml")
  write(
    baseFile,
    json([{ id: "gated", name: "bundle-c", config: { key: "probe-g", value: "gated" }, inject: ["probe-late"] }])
  )
  addBundle(dir, "bundle-a", "probe-a", "base-a")
  addBundle(dir, "bundle-b", "probe-b", "base-b")
  addBundle(dir, "bundle-c", "probe-c", "base-c")
  const writeManifest = (bundles: ReadonlyArray<string>) =>
    write(
      join(dir, "package.json"),
      json({ name: "dsh-profile-test", private: true, dependencies: {}, dsh: { profile: { bundles } } })
    )
  writeManifest(["bundle-a", "bundle-c"])
  let overrides: ReadonlyArray<object> = [{ id: "bundle-b", config: { key: "probe-late", value: "late" } }]
  const writePatch = () => write(join(dir, "cordis.patch.yml"), json(overrides))
  writePatch()
  const trace: Array<string> = []
  Object.assign(globalThis, { __profileTrace: trace })
  const actions: Record<string, () => void> = {
    mount: () => {},
    provide: () => writeManifest(["bundle-a", "bundle-b", "bundle-c"]),
    withdraw: () => writeManifest(["bundle-a", "bundle-c"]),
    restore: () => writeManifest(["bundle-a", "bundle-b", "bundle-c"]),
    patch: () => {
      overrides = [{ id: "bundle-b", config: { key: "probe-late", value: "late2" } }]
      writePatch()
    }
  }
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const current = yield* watchProfile({
        dir,
        // Replaced by the layers the profile's own files give, on every read.
        layers: [],
        resolveBundle: (name) => join(dir, "node_modules", name),
        packageDirs: new Map(
          ["bundle-a", "bundle-b", "bundle-c"].map((name) => [name, join(dir, "node_modules", name)])
        )
      })
      // macOS FSEvents can drop a write that lands right after the watcher is ready. Give the first write a clear window.
      yield* Effect.sleep("500 millis")
      const observe = (cursor: number) =>
        Effect.gen(function*() {
          const loaded = yield* Ref.get(current)
          const context = yield* Cordis.Context.from(loaded.launched)
          return {
            events: trace.slice(cursor),
            services: Object.fromEntries(
              SERVICES.map((id) => [id, (context.get(`probe-${id}`) as string | undefined) ?? null])
            )
          } satisfies Observed
        })
      return yield* runSteps(SCENARIO, SERVICES, actions, trace, observe)
    })))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const dshSteps = (): Record<string, Steps[string] & { readonly matched: boolean }> =>
  runDshSpec<{ steps: Record<string, Steps[string] & { readonly matched: boolean }> }>("entry-inject", {
    PROFILE_BUNDLE_TEMPLATE: TEMPLATE,
    PROFILE_SCENARIO: JSON.stringify(SCENARIO)
  }).steps

describe("entry-level inject on a DSH apply component, DSH host and loader", () => {
  test("the loader holds a gated component until its injected service appears", async () => {
    const steps = await loaderSteps()
    for (const expected of SCENARIO) {
      const step = steps[expected.name]
      console.info(`[entry-inject] loader ${expected.name}: ${step?.ms} ms`)
      expect(step, expected.name).toBeDefined()
      expect([...step!.events].sort(), expected.name).toEqual([...expected.events].sort())
      expect(step!.services, expected.name).toEqual(
        Object.fromEntries(SERVICES.map((id) => [id, expected.services[id] ?? null]))
      )
      expect(step!.ms, `${expected.name} took ${step!.ms} ms`).toBeLessThan(TIMEOUT_MS)
    }
  }, 60_000)

  test.skipIf(skip !== undefined)("the DSH host reaches every step", () => {
    const dsh = dshSteps()
    for (const expected of SCENARIO) {
      const step = dsh[expected.name]
      console.info(`[entry-inject] dsh ${expected.name}: ${step?.matched ? `${step.ms} ms` : "not reached"}`)
      expect(step, expected.name).toBeDefined()
      expect(step!.matched, expected.name).toBe(true)
      expect([...step!.events].sort(), expected.name).toEqual([...expected.events].sort())
      expect(step!.services, expected.name).toEqual(
        Object.fromEntries(SERVICES.map((id) => [id, expected.services[id] ?? null]))
      )
    }
  }, 120_000)

  test.skipIf(skip !== undefined)("the two hosts agree at every step", async () => {
    const loader = await loaderSteps()
    const dsh = dshSteps()
    for (const expected of SCENARIO) {
      expect(dsh[expected.name]!.matched, expected.name).toBe(true)
      expect([...dsh[expected.name]!.events].sort(), expected.name).toEqual([...loader[expected.name]!.events].sort())
      expect(dsh[expected.name]!.services, expected.name).toEqual(loader[expected.name]!.services)
    }
  }, 180_000)
})
