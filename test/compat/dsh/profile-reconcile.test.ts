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
 * The profile on the pinned DSH host and on this loader, changed on disk in the same order. Each change must settle
 * within 5 seconds, and both hosts must report the same events and service values.
 *
 * The profile has three bundles, `bundle-a`, `bundle-b`, `bundle-c`, each providing `probe-<id>`:
 *
 * - `mount`: the manifest lists `a` and `b`.
 * - `manifest`: the manifest lists `a` and `c`. `c` starts, `b` stops and its service goes away, `a` keeps its instance.
 * - `patch`: the profile patch overrides `a`'s value. `a` restarts and its service reads the new value.
 * - `revert`: the override is removed. `a` restarts with its bundle value.
 * - `remove`: the manifest drops `a`. Its service is gone, so nothing is left behind.
 * - `yaml-add`, `yaml-update`, `yaml-remove`: `cordis.yml` adds an entry `x` from bundle `c`, changes its value, and
 *   removes it.
 * - `dependency`: a file `c` imports changes. `c` restarts with the new value.
 *
 * On DSH the dependency change needs a profile reconcile to be picked up. The DSH spec writes the profile patch for it.
 * That is DSH's own behavior, recorded in docs/SEMANTIC-DIVERGENCES.md, and the loader needs no trigger.
 */

const SERVICES = ["a", "b", "c", "x"] as const
const SCENARIO: ReadonlyArray<Expectation> = [
  {
    name: "mount",
    events: ["start:probe-a=base-a", "start:probe-b=base-b"],
    services: { a: "base-a", b: "base-b", c: null }
  },
  {
    name: "manifest",
    events: ["start:probe-c=base-c", "stop:probe-b"],
    services: { a: "base-a", b: null, c: "base-c" }
  },
  {
    name: "patch",
    events: ["start:probe-a=patched", "stop:probe-a"],
    services: { a: "patched", b: null, c: "base-c" }
  },
  { name: "revert", events: ["start:probe-a=base-a", "stop:probe-a"], services: { a: "base-a", b: null, c: "base-c" } },
  { name: "remove", events: ["stop:probe-a"], services: { a: null, b: null, c: "base-c" } },
  { name: "yaml-add", events: ["start:probe-x=yaml-x"], services: { c: "base-c", x: "yaml-x" } },
  { name: "yaml-update", events: ["start:probe-x=yaml-y", "stop:probe-x"], services: { c: "base-c", x: "yaml-y" } },
  { name: "yaml-remove", events: ["stop:probe-x"], services: { c: "base-c", x: null } },
  { name: "dependency", events: ["start:probe-c=base-c-dep", "stop:probe-c"], services: { c: "base-c-dep" } }
]

const skip = dshSkipReason()
if (skip !== undefined) console.warn(`[profile-reconcile] DSH side skipped: ${skip}`)

/** Same operations as the DSH spec, against the loader's layout: manifest, profile patch, cordis.yml, bundles. */
const loaderSteps = async (): Promise<Steps> => {
  const home = mkdtempSync(join(tmpdir(), "profile-reconcile-loader-"))
  const dir = join(home, "profile")
  const baseFile = join(dir, "cordis.yml")
  write(baseFile, "[]\n")
  addBundle(dir, "bundle-a", "probe-a", "base-a")
  addBundle(dir, "bundle-b", "probe-b", "base-b")
  addBundle(dir, "bundle-c", "probe-c", "base-c")
  const writeManifest = (bundles: ReadonlyArray<string>) =>
    write(
      join(dir, "package.json"),
      json({ name: "dsh-profile-test", private: true, dependencies: {}, dsh: { profile: { bundles } } })
    )
  writeManifest(["bundle-a", "bundle-b"])
  let overrides: ReadonlyArray<object> = []
  const writePatch = () => write(join(dir, "cordis.patch.yml"), json(overrides))
  writePatch()
  const trace: Array<string> = []
  Object.assign(globalThis, { __profileTrace: trace })
  const actions: Record<string, () => void> = {
    mount: () => {},
    manifest: () => writeManifest(["bundle-a", "bundle-c"]),
    patch: () => {
      overrides = [{ id: "bundle-a", config: { key: "probe-a", value: "patched" } }]
      writePatch()
    },
    revert: () => {
      overrides = []
      writePatch()
    },
    remove: () => writeManifest(["bundle-c"]),
    "yaml-add": () =>
      write(baseFile, json([{ id: "extra", name: "bundle-c", config: { key: "probe-x", value: "yaml-x" } }])),
    "yaml-update": () =>
      write(baseFile, json([{ id: "extra", name: "bundle-c", config: { key: "probe-x", value: "yaml-y" } }])),
    "yaml-remove": () => write(baseFile, json([])),
    dependency: () => write(join(dir, "node_modules", "bundle-c", "suffix.mjs"), "export const SUFFIX = \"-dep\"\n")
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
      // Services are read from the profile that is current now, since every reload replaces its launch.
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

/**
 * Steps DSH does not reach at this revision. It reads `cordis.yml` once at boot: its HMR watches only the manifest and
 * the patch files, and the include plugin has no file watcher. So an entry edit changes nothing on DSH. This is recorded
 * in docs/SEMANTIC-DIVERGENCES.md, and the test pins it, so a DSH change that starts reacting fails here.
 */
const DSH_IGNORES_BASE_CONFIG: ReadonlySet<string> = new Set(["yaml-add", "yaml-update", "yaml-remove"])

type DshStep = Steps[string] & { readonly matched: boolean }

/** The DSH side: the spec runs in the pinned checkout and writes what each step observed to a result file. */
const dshSteps = (): Record<string, DshStep> =>
  runDshSpec<{ steps: Record<string, DshStep> }>("profile-reconcile", {
    PROFILE_BUNDLE_TEMPLATE: TEMPLATE,
    PROFILE_SCENARIO: JSON.stringify(SCENARIO)
  }).steps

const expectScenario = (host: string, steps: Steps) => {
  for (const expected of SCENARIO) {
    const step = steps[expected.name]
    console.info(`[profile-reconcile] ${host} ${expected.name}: ${step?.ms} ms`)
    expect(step, expected.name).toBeDefined()
    expect([...step!.events].sort(), expected.name).toEqual([...expected.events].sort())
    expect(step!.services, expected.name).toEqual(
      Object.fromEntries(SERVICES.map((id) => [id, expected.services[id] ?? null]))
    )
    expect(step!.ms, `${expected.name} took ${step!.ms} ms`).toBeLessThan(TIMEOUT_MS)
  }
}

describe("profile manifest, patch, config, and bundle imports, DSH host and loader", () => {
  test("the loader reaches every expected state within 5 seconds per change", async () => {
    expectScenario("loader", await loaderSteps())
  }, 60_000)

  test.skipIf(skip !== undefined)("the DSH host reaches every step except the cordis.yml edits it ignores", () => {
    const dsh = dshSteps()
    for (const expected of SCENARIO) {
      const step = dsh[expected.name]
      console.info(`[profile-reconcile] dsh ${expected.name}: ${step?.matched ? `${step.ms} ms` : "not reached"}`)
      expect(step, expected.name).toBeDefined()
      if (DSH_IGNORES_BASE_CONFIG.has(expected.name)) {
        expect(step!.matched, expected.name).toBe(false)
        expect(step!.events, expected.name).toEqual([])
        expect(step!.services.x, expected.name).toBeNull()
        expect(step!.services.c, expected.name).toBe("base-c")
        continue
      }
      expect(step!.matched, expected.name).toBe(true)
      expect([...step!.events].sort(), expected.name).toEqual([...expected.events].sort())
      expect(step!.services, expected.name).toEqual(
        Object.fromEntries(SERVICES.map((id) => [id, expected.services[id] ?? null]))
      )
      expect(step!.ms, `${expected.name} took ${step!.ms} ms`).toBeLessThan(TIMEOUT_MS)
    }
  }, 240_000)

  test.skipIf(skip !== undefined)(
    "the two hosts report the same events and services at every step DSH reaches",
    async () => {
      const loader = await loaderSteps()
      const dsh = dshSteps()
      for (const expected of SCENARIO) {
        if (!dsh[expected.name]!.matched) continue
        expect([...dsh[expected.name]!.events].sort(), expected.name).toEqual([...loader[expected.name]!.events].sort())
        expect(dsh[expected.name]!.services, expected.name).toEqual(loader[expected.name]!.services)
      }
    },
    300_000
  )
})
