import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DSH_SRC, DSH_VITEST, dshEnv, dshSkipReason } from "./dsh-host.ts"

/**
 * The same three outcomes, run on the pinned DSH host and on this loader.
 *
 * This file runs DSH's own HMR tests on the DSH side. The other files in this directory run the same kinds of change on
 * both hosts, and this file is the reference for what DSH itself asserts.
 *
 * | Scenario | DSH test (packages/boot/hmr) | DSH result | This loader |
 * | --- | --- | --- | --- |
 * | Source replaced | package-reload: "replaces a plugin upgraded in place…" | stops v1, starts v2 | `plugin-reload.test.ts` mounts v2 |
 * | Dependency file changed | package-reload: "replaces the importers of a changed shared dependency only" | stops, starts again with the new value | `plugin-watch.test.ts` reloads from the imported file |
 * | Activation fails | modules: "rejects failed replacement activation and restores the prior plugin" | throws, then the previous plugin is mounted again | `plugin-reload.test.ts` rolls back and records the plugin's own message |
 * | Import fails | package-reload: "stops a plugin whose replacement fails to load…" | stops the running plugin; a later corrected file starts the new one | `plugin-reload.test.ts` stops it (`restored: false`) and the next reload starts the fix |
 *
 * Run with `DSH_SRC=/path/to/checkout bun test test/compat/dsh`. See `dsh-host.ts` for the pinned revision and Node version.
 */

const skip = dshSkipReason()
if (skip !== undefined) console.warn(`[hmr-scenarios] DSH side skipped: ${skip}`)

const config = `import tsconfigPaths from "vite-tsconfig-paths"
import { defineConfig } from "vitest/config"
import { standardDecoratorPlugin } from "./vitest.shared.ts"
export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ["./tsconfig.base.json"] })],
  test: { include: ["packages/boot/hmr/tests/**/*.spec.ts"] }
})
`

describe("DSH host hot reload", () => {
  test.skipIf(skip !== undefined)(
    "passes the source, dependency, and activation-rollback scenarios on the pinned host",
    () => {
      const configPath = join(DSH_SRC, "vitest.hmr.config.ts")
      writeFileSync(configPath, config)
      try {
        const run = spawnSync(
          DSH_VITEST,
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
          { cwd: DSH_SRC, encoding: "utf8", env: dshEnv() }
        )
        if (run.status !== 0) {
          throw new Error(run.stdout + run.stderr)
        }
        expect(run.status).toBe(0)
      } finally {
        rmSync(configPath, { force: true })
      }
    },
    // Runs vitest in the DSH checkout, which takes longer than bun's 5 second default.
    180_000
  )
})
