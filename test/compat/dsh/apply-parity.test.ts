import { watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { eventually } from "../../loader/fixtures/eventually.ts"

/**
 * The same `export function apply(ctx, config)` plugin, run on the pinned DSH host (4b399c39) and on this loader.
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

const root = process.env.DSH_SRC ?? "/tmp/dsh-src"
const nodeHome = spawnSync("mise", ["where", "node@24.22.3"], { encoding: "utf8" }).stdout.trim()
const ready = existsSync(join(root, "packages/boot/hmr/tests/package-reload.spec.ts"))
  && existsSync(join(root, "node_modules/.bin/vitest"))
  && nodeHome.length > 0

const RUNNING = new URL("./fixtures/apply-running.tpl", import.meta.url).pathname
const FAILING = new URL("./fixtures/apply-failing.tpl", import.meta.url).pathname
const HOST = new URL("./host/apply-parity.spec.ts.txt", import.meta.url).pathname
const render = (template: string, version: string) => template.replaceAll("__VERSION__", version)
const write = (path: string, contents: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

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
      write(plugin, render(readFileSync(RUNNING, "utf8"), "v2"))
      const replaced = yield* eventually(snapshot, (t) => t.includes("start:v2"))
      write(plugin, render(readFileSync(FAILING, "utf8"), "bad"))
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

/** The DSH side: runs the spec in the pinned checkout, which writes its steps to a JSON file. */
const dshSteps = (): Steps => {
  const home = mkdtempSync(join(tmpdir(), "apply-parity-dsh-"))
  const out = join(home, "steps.json")
  const config = `import tsconfigPaths from "vite-tsconfig-paths"
import { defineConfig } from "vitest/config"
import { standardDecoratorPlugin } from "./vitest.shared.ts"
export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ["./tsconfig.base.json"] })],
  test: { include: ["packages/boot/hmr/tests/apply-parity.spec.ts"], testTimeout: 20000 }
})
`
  write(join(root, "vitest.apply-parity.config.ts"), config)
  write(join(root, "packages/boot/hmr/tests/apply-parity.spec.ts"), readFileSync(HOST, "utf8"))
  try {
    const run = spawnSync(
      join(root, "node_modules/.bin/vitest"),
      ["run", "--config", "vitest.apply-parity.config.ts"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(nodeHome, "bin")}:${process.env.PATH ?? ""}`,
          APPLY_RUNNING_TEMPLATE: RUNNING,
          APPLY_FAILING_TEMPLATE: FAILING,
          APPLY_PARITY_OUT: out
        }
      }
    )
    if (run.status !== 0) throw new Error(run.stdout + run.stderr)
    return (JSON.parse(readFileSync(out, "utf8")) as { steps: Steps }).steps
  } finally {
    rmSync(join(root, "vitest.apply-parity.config.ts"), { force: true })
    rmSync(join(root, "packages/boot/hmr/tests/apply-parity.spec.ts"), { force: true })
    rmSync(home, { recursive: true, force: true })
  }
}

let dsh: Steps | undefined
const dshOnce = () => (dsh ??= dshSteps())

describe("apply component on the DSH host and the loader", () => {
  test("the loader mounts, replaces, and restores the previous version on an activation failure", async () => {
    const loader = await loaderSteps()
    expect(loader.mounted).toEqual(["start:v1"])
    expect(loader.replaced).toEqual(["start:v1", "stop:v1", "start:v2"])
    expect(loader.failed).toEqual(["start:v1", "stop:v1", "start:v2", "stop:v2", "start:bad", "start:v2"])
  }, 60_000)

  test.skipIf(!ready)("mount and replacement match DSH", async () => {
    const loader = await loaderSteps()
    expect(dshOnce().mounted).toEqual(loader.mounted)
    expect(dshOnce().replaced).toEqual(loader.replaced)
  }, 120_000)

  test.skipIf(!ready)("on an activation failure DSH leaves the new version failed and the old one stopped", () => {
    // Known divergence. DSH's reconcile applies the generation before the failure is judged. `recompose` restores
    // stopped rows only when it has not applied, so the trace ends on the failed start.
    expect(dshOnce().failed).toEqual(["start:v1", "stop:v1", "start:v2", "stop:v2", "start:bad"])
  }, 120_000)
})
