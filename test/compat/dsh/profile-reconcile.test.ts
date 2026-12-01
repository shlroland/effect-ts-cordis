import { Cordis } from "@etsc/core"
import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Ref, Schema } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { dshSkipReason, runDshSpec } from "./dsh-host.ts"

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

type Expectation = {
  readonly name: string
  readonly events: ReadonlyArray<string>
  readonly services: Record<string, string | null>
}
type Steps = Record<
  string,
  { readonly events: ReadonlyArray<string>; readonly services: Record<string, string | null>; readonly ms: number }
>
type Observed = { readonly events: ReadonlyArray<string>; readonly services: Record<string, string | null> }

class StepError extends Schema.TaggedError<StepError>()("StepError", { message: Schema.String }) {}

const SERVICES = ["a", "b", "c", "x"] as const
const TIMEOUT_MS = 5000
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

const TEMPLATE = new URL("./fixtures/pr2-bundle.tpl", import.meta.url).pathname
const write = (path: string, contents: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

const addBundle = (dir: string, name: string, key: string, value: string) => {
  const bundle = join(dir, "node_modules", name)
  write(
    join(bundle, "package.json"),
    json({
      name,
      version: "1.0.0",
      type: "module",
      main: "./index.mjs",
      exports: "./index.mjs",
      dsh: { bundle: { patch: "./cordis.patch.yml" } }
    })
  )
  write(join(bundle, "cordis.patch.yml"), json([{ insert: [{ id: name, name, config: { key, value } }] }]))
  write(join(bundle, "index.mjs"), readFileSync(TEMPLATE, "utf8"))
  write(join(bundle, "suffix.mjs"), "export const SUFFIX = \"\"\n")
}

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
          }
        })
      return yield* runSteps(actions, trace, observe)
    })))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/**
 * Runs each step: act, poll the observed trace and services until they match or the timeout passes, then wait a quiet
 * window so a trailing event still fails the step.
 */
const runSteps = <E, R>(
  actions: Record<string, () => void>,
  trace: ReadonlyArray<string>,
  observe: (cursor: number) => Effect.Effect<Observed, E, R>
): Effect.Effect<Steps, E | StepError, R> =>
  Effect.gen(function*() {
    const steps: Steps = {}
    let cursor = 0
    for (const expected of SCENARIO) {
      const began = performance.now()
      const start = cursor
      actions[expected.name]!()
      let observed = yield* observe(start)
      while (!matches(observed, expected)) {
        if (performance.now() - began > TIMEOUT_MS) {
          return yield* new StepError({
            message: `[loader] ${expected.name}: ${JSON.stringify(observed)} is not ${JSON.stringify(expected)}`
          })
        }
        yield* Effect.sleep("50 millis")
        observed = yield* observe(start)
      }
      const ms = Math.round(performance.now() - began)
      // Quiet window: a trailing event after the expected state is a failure, not a pass.
      yield* Effect.sleep("300 millis")
      observed = yield* observe(start)
      if (!matches(observed, expected)) {
        return yield* new StepError({
          message: `[loader] ${expected.name}: state moved after settling ${JSON.stringify(observed)}`
        })
      }
      steps[expected.name] = { ...observed, ms }
      cursor = trace.length
    }
    return steps
  })

const matches = (observed: Observed, expected: Expectation) =>
  JSON.stringify([...observed.events].sort()) === JSON.stringify([...expected.events].sort())
  && JSON.stringify(observed.services) === JSON.stringify(Object.fromEntries(
      SERVICES.map((id) => [id, expected.services[id] ?? null])
    ))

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
