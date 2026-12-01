import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The same three outcomes, run on the pinned DSH host (4b399c39) and on this loader.
 *
 * | Scenario | DSH test (packages/boot/hmr) | DSH result | This loader |
 * | --- | --- | --- | --- |
 * | Source replaced | package-reload: "replaces a plugin upgraded in place…" | stops v1, starts v2 | `plugin-reload.test.ts` mounts v2 |
 * | Dependency file changed | package-reload: "replaces the importers of a changed shared dependency only" | stops, starts again with the new value | `plugin-watch.test.ts` reloads from the imported file |
 * | Activation fails | modules: "rejects failed replacement activation and restores the prior plugin" | throws, then the previous plugin is mounted again | `plugin-reload.test.ts` rolls back and records the plugin's own message |
 *
 * One DSH path differs and is not what #4 calls rollback. "stops a plugin whose replacement fails to load and starts
 * its corrected files" unmounts the running plugin and rejects; a later reload with corrected files starts the new
 * one. This loader fails that reload before unmounting, so the previous plugin keeps running.
 */
const root = process.env.DSH_SRC ?? "/tmp/dsh-src"
const nodeHome = spawnSync("mise", ["where", "node@24.22.3"], { encoding: "utf8" }).stdout.trim()
const ready = existsSync(join(root, "packages/boot/hmr/tests/package-reload.spec.ts"))
  && existsSync(join(root, "node_modules/.bin/vitest"))
  && nodeHome.length > 0

const config = `import tsconfigPaths from "vite-tsconfig-paths"
import { defineConfig } from "vitest/config"
import { standardDecoratorPlugin } from "./vitest.shared.ts"
export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ["./tsconfig.base.json"] })],
  test: { include: ["packages/boot/hmr/tests/**/*.spec.ts"] }
})
`

describe("DSH host hot reload", () => {
  test.skipIf(!ready)("passes the source, dependency, and activation-rollback scenarios on the pinned host", () => {
    writeFileSync(join(root, "vitest.hmr.config.ts"), config)
    const run = spawnSync(
      join(root, "node_modules/.bin/vitest"),
      [
        "run",
        "--config",
        "vitest.hmr.config.ts",
        "packages/boot/hmr/tests/package-reload.spec.ts",
        "packages/boot/hmr/tests/modules.spec.ts",
        "-t",
        [
          "replaces a plugin upgraded in place with the configuration of its new bundle patch$",
          "replaces the importers of a changed shared dependency only",
          "rejects failed replacement activation and restores the prior plugin"
        ].join("|")
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(nodeHome, "bin")}:${process.env.PATH ?? ""}` }
      }
    )
    if (run.status !== 0) {
      throw new Error(run.stdout + run.stderr)
    }
    expect(run.status).toBe(0)
  })
})
