import { Cordis } from "@etsc/core"
import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Ref, Schema } from "effect"

class StepError extends Schema.TaggedError<StepError>()("StepError", { message: Schema.String }) {}
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/**
 * PR 2: the same profile on the pinned DSH host (4b399c39) and on this loader, changed on disk in the same order.
 *
 * The profile has three bundles, `bundle-a`, `bundle-b`, `bundle-c`, each providing a service `probe-<id>`. The steps:
 *
 * - `mount`: the manifest lists `a` and `b`.
 * - `manifest`: the manifest lists `a` and `c`. `c` starts, `b` stops and its service goes away, and `a` keeps its instance.
 * - `patch`: the profile patch overrides `a`'s value. `a` restarts and its service reads the new value.
 * - `revert`: the override is removed. `a` restarts with its bundle value.
 * - `remove`: the manifest drops `a`. Its service is gone, so no value is left behind.
 *
 * Each change must settle within 5 seconds. Both hosts record the same events and service values, and the step times.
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

const SERVICES = ["a", "b", "c"] as const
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
  { name: "remove", events: ["stop:probe-a"], services: { a: null, b: null, c: "base-c" } }
]

const root = process.env.DSH_SRC ?? "/tmp/dsh-src"
const nodeHome = spawnSync("mise", ["where", "node@24.22.3"], { encoding: "utf8" }).stdout.trim()
const ready = existsSync(join(root, "packages/boot/hmr/tests/package-reload.spec.ts"))
  && existsSync(join(root, "node_modules/.bin/vitest"))
  && nodeHome.length > 0

const TEMPLATE = new URL("./fixtures/pr2-bundle.tpl", import.meta.url).pathname
const HOST = new URL("./host/profile-reconcile.spec.ts.txt", import.meta.url).pathname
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
}

/** Same operations as the DSH spec, against the loader's profile layout: manifest, profile patch, bundles. */
const loaderSteps = async (): Promise<Steps> => {
  const home = mkdtempSync(join(tmpdir(), "profile-reconcile-loader-"))
  const dir = join(home, "profile")
  write(join(dir, "cordis.yml"), "[]\n")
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
    remove: () => writeManifest(["bundle-c"])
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
      // The services are read from the profile that is current now, since every reload replaces its launch.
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
    const steps: Record<
      string,
      { events: ReadonlyArray<string>; services: Record<string, string | null>; ms: number }
    > = {}
    let cursor = 0
    for (const expected of SCENARIO) {
      const began = performance.now()
      const start = cursor
      actions[expected.name]!()
      let observed = yield* observe(start)
      while (!matches(observed, expected)) {
        if (performance.now() - began > TIMEOUT_MS) {
          return yield* new StepError({
            message: `${expected.name}: ${JSON.stringify(observed)} is not ${JSON.stringify(expected)}`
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
          message: `${expected.name}: state moved after settling ${JSON.stringify(observed)}`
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

/** The DSH side: the spec runs in the pinned checkout and writes the same steps to a JSON file. */
const dshSteps = (): Steps => {
  const home = mkdtempSync(join(tmpdir(), "profile-reconcile-dsh-"))
  const out = join(home, "steps.json")
  const config = `import tsconfigPaths from "vite-tsconfig-paths"
import { defineConfig } from "vitest/config"
import { standardDecoratorPlugin } from "./vitest.shared.ts"
export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ["./tsconfig.base.json"] })],
  test: { include: ["packages/boot/hmr/tests/profile-reconcile.spec.ts"], testTimeout: 30000 }
})
`
  write(join(root, "vitest.profile-reconcile.config.ts"), config)
  write(join(root, "packages/boot/hmr/tests/profile-reconcile.spec.ts"), readFileSync(HOST, "utf8"))
  try {
    const run = spawnSync(
      join(root, "node_modules/.bin/vitest"),
      ["run", "--config", "vitest.profile-reconcile.config.ts"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(nodeHome, "bin")}:${process.env.PATH ?? ""}`,
          PR2_BUNDLE_TEMPLATE: TEMPLATE,
          PR2_SCENARIO: JSON.stringify(SCENARIO),
          PR2_PARITY_OUT: out
        }
      }
    )
    if (run.status !== 0) throw new Error(run.stdout + run.stderr)
    return (JSON.parse(readFileSync(out, "utf8")) as { steps: Steps }).steps
  } finally {
    rmSync(join(root, "vitest.profile-reconcile.config.ts"), { force: true })
    rmSync(join(root, "packages/boot/hmr/tests/profile-reconcile.spec.ts"), { force: true })
    rmSync(home, { recursive: true, force: true })
  }
}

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

describe("profile manifest and patch reconciliation, DSH host and loader", () => {
  test("the loader reaches every expected state within 5 seconds per change", async () => {
    expectScenario("loader", await loaderSteps())
  }, 60_000)

  test.skipIf(!ready)("the DSH host reaches every expected state within 5 seconds per change", () => {
    expectScenario("dsh", dshSteps())
  }, 120_000)

  test.skipIf(!ready)("the two hosts report the same events and services at every step", async () => {
    const loader = await loaderSteps()
    const dsh = dshSteps()
    for (const expected of SCENARIO) {
      expect([...dsh[expected.name]!.events].sort(), expected.name).toEqual([...loader[expected.name]!.events].sort())
      expect(dsh[expected.name]!.services, expected.name).toEqual(loader[expected.name]!.services)
    }
  }, 180_000)
})
