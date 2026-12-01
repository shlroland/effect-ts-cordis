import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { eventually } from "../../loader/fixtures/eventually.ts"
import { dshSkipReason, runDshSpec } from "./dsh-host.ts"

/**
 * The same `export function apply(ctx, config)` plugin, run on the pinned DSH host and on this loader.
 *
 * Each host gets the same file edits. The DSH side also writes its profile patch, since DSH's HMR ignores `node_modules`
 * and reconciles a profile only when its patch or manifest changes. The loader watches the bundle file directly.
 *
 * Both hosts record the same `start`/`stop` trace. The first two steps (mount, replacement) match. The activation
 * failure does not: DSH leaves the old version stopped, the loader restores it. Each host's outcome is asserted below.
 */

type Steps = {
  readonly mounted: ReadonlyArray<string>
  readonly replaced: ReadonlyArray<string>
  readonly failed: ReadonlyArray<string>
}

const skip = dshSkipReason()
if (skip !== undefined) console.warn(`[apply-parity] DSH side skipped: ${skip}`)

const RUNNING = new URL("./fixtures/apply-running.tpl", import.meta.url).pathname
const FAILING = new URL("./fixtures/apply-failing.tpl", import.meta.url).pathname
const render = (template: string, version: string) => template.replaceAll("__VERSION__", version)
const write = (path: string, contents: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/**
 * Writes `contents` until `seen` holds, rewriting it at most five times. macOS FSEvents can drop a write that lands right
 * after the watcher reports ready, so one write is not enough to prove a reload. The rewrites are the same contents.
 */
const writeUntil = (
  path: string,
  contents: string,
  trace: ReadonlyArray<string>,
  seen: (t: ReadonlyArray<string>) => boolean
) =>
  Effect.gen(function*() {
    for (let attempt = 0; attempt < 5; attempt++) {
      write(path, contents)
      for (let tick = 0; tick < 20; tick++) {
        if (seen(trace)) return
        yield* Effect.sleep("50 millis")
      }
    }
  })

/** The loader side: the same file edits, each step read from the trace the plugin writes. */
const loaderSteps = async (): Promise<Steps> => {
  const home = mkdtempSync(join(tmpdir(), "apply-parity-loader-"))
  const dir = join(home, "profile")
  const bundle = join(home, "addon")
  write(join(dir, "package.json"), JSON.stringify({ name: "hot", private: true }))
  write(join(dir, "cordis.yml"), "- id: addon\n  name: addon\n")
  write(join(bundle, "package.json"), JSON.stringify({ name: "addon", type: "module", main: "./index.mjs" }))
  const plugin = join(bundle, "index.mjs")
  write(plugin, render(readFileSync(RUNNING, "utf8"), "v1"))
  const trace: Array<string> = []
  Object.assign(globalThis, { __applyTrace: trace })
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      yield* watchProfile({ dir, layers: [], packageDirs: new Map([["addon", bundle]]) })
      const snapshot = Effect.sync(() => [...trace])
      const mounted = yield* eventually(snapshot, (t) => t.includes("start:v1"))
      yield* writeUntil(plugin, render(readFileSync(RUNNING, "utf8"), "v2"), trace, (t) => t.includes("start:v2"))
      const replaced = yield* eventually(snapshot, (t) => t.includes("start:v2"))
      yield* writeUntil(plugin, render(readFileSync(FAILING, "utf8"), "bad"), trace, (t) => t.includes("start:bad"))
      const failed = yield* eventually(snapshot, (t) => {
        const bad = t.lastIndexOf("start:bad")
        return bad >= 0 && t.slice(bad).includes("start:v2")
      })
      return { mounted, replaced, failed }
    })))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const dshSteps = (): Steps =>
  runDshSpec<{ steps: Steps }>("apply-parity", {
    APPLY_RUNNING_TEMPLATE: RUNNING,
    APPLY_FAILING_TEMPLATE: FAILING
  }).steps

describe("apply component on the DSH host and the loader", () => {
  test("the loader mounts, replaces, and restores the previous version on an activation failure", async () => {
    const loader = await loaderSteps()
    expect(loader.mounted).toEqual(["start:v1"])
    expect(loader.replaced).toEqual(["start:v1", "stop:v1", "start:v2"])
    expect(loader.failed).toEqual(["start:v1", "stop:v1", "start:v2", "stop:v2", "start:bad", "start:v2"])
  }, 60_000)

  test.skipIf(skip !== undefined)("mount and replacement match DSH", async () => {
    const loader = await loaderSteps()
    const dsh = dshSteps()
    expect(dsh.mounted).toEqual(loader.mounted)
    expect(dsh.replaced).toEqual(loader.replaced)
  }, 120_000)

  test.skipIf(skip !== undefined)(
    "on an activation failure DSH leaves the new version failed and the old one stopped",
    () => {
      // Known divergence. DSH's reconcile applies the generation before the failure is judged. `recompose` restores
      // stopped rows only when it has not applied, so the trace ends on the failed start.
      expect(dshSteps().failed).toEqual(["start:v1", "stop:v1", "start:v2", "stop:v2", "start:bad"])
    },
    120_000
  )
})
