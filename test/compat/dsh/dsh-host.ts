import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { dependencies } from "../../../examples/mixed-runtime/package.json"

/**
 * The entry for the DSH compatibility tests in this directory.
 *
 * Run them with `DSH_SRC=/path/to/deepseek-harness bun test test/compat/dsh`. The checkout must be at `PINNED_COMMIT`,
 * with its dependencies installed (`node_modules/.bin/vitest`). By default, missing prerequisites skip DSH tests and
 * print the reason. `DSH_PARITY_REQUIRED=1` makes missing prerequisites a failure.
 * DSH requires Node `^24.22.3` or `>=26.13.1`; the tests run it through `mise` at `NODE_VERSION`.
 *
 * Each DSH spec in `host/` is copied into the checkout, run by its vitest with its own config, and its result file is
 * read back. The Cordis side is this repository's loader, which runs in the bun process. The two sides are separate
 * processes and share only the templates and the expected results.
 */

/** The DSH revision these tests were written against. */
export const PINNED_COMMIT = "22a53e17f6b4c38096bfa655da76c46f2f9887b3"
export const PINNED_VERSION = dependencies["@deepseek-ai/dsh-agent"]
export const NODE_VERSION = "24.22.3"
export const DSH_SRC = process.env.DSH_SRC ?? "/tmp/dsh-src"

const HOST_DIR = new URL("./host/", import.meta.url).pathname

/**
 * Why the DSH side cannot run here, or `undefined` when it can. The reason is printed by the tests that skip, so a skip
 * is never silent.
 */
const checkDshEnvironment = (): string | undefined => {
  if (!existsSync(join(DSH_SRC, "node_modules/.bin/vitest"))) {
    return `no DSH checkout with dependencies at ${DSH_SRC} (set DSH_SRC)`
  }
  const head = spawnSync("git", ["-C", DSH_SRC, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim()
  if (head !== PINNED_COMMIT) {
    return `DSH checkout is at ${head || "an unknown revision"}, expected ${PINNED_COMMIT}`
  }
  const { version } = JSON.parse(readFileSync(join(DSH_SRC, "package.json"), "utf8"))
  if (version !== PINNED_VERSION) throw new Error(`DSH source is ${version}, examples pin ${PINNED_VERSION}`)
  if (nodeBin() === undefined) return `mise has no node@${NODE_VERSION} (run mise install)`
  return undefined
}

export const dshSkipReason = (): string | undefined => {
  const reason = checkDshEnvironment()
  if (reason !== undefined && process.env.DSH_PARITY_REQUIRED === "1") {
    throw new Error(`DSH parity environment is required: ${reason}`)
  }
  return reason
}

/** `bin` directory of the Node version DSH requires, or `undefined` when mise does not have it. */
const nodeBin = (): string | undefined => {
  const where = spawnSync("mise", ["where", `node@${NODE_VERSION}`], { encoding: "utf8" })
  const home = where.stdout?.trim() ?? ""
  return where.status === 0 && home.length > 0 ? join(home, "bin") : undefined
}

/** Environment for a process that runs inside the DSH checkout: the DSH Node version first on `PATH`. */
export const dshEnv = (): Record<string, string> => {
  const bin = nodeBin()
  if (bin === undefined) throw new Error(`mise has no node@${NODE_VERSION}`)
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } as Record<string, string>
}

export const DSH_VITEST = join(DSH_SRC, "node_modules/.bin/vitest")

const write = (path: string, contents: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

/**
 * Runs `host/<name>.spec.ts.txt` in the DSH checkout. The spec receives `PARITY_OUT` (a JSON result file it writes) and
 * the `env` given here. Its config and copy are removed afterwards. Throws with the vitest output if the spec fails.
 */
export const runDshSpec = <A>(name: string, env: Record<string, string>): A => {
  const out = join(mkdtempSync(join(tmpdir(), `dsh-${name}-`)), "result.json")
  const config = `vitest.${name}.config.ts`
  const spec = join(DSH_SRC, "packages/boot/hmr/tests", `${name}.spec.ts`)
  write(
    join(DSH_SRC, config),
    `import tsconfigPaths from "vite-tsconfig-paths"
import { defineConfig } from "vitest/config"
import { standardDecoratorPlugin } from "./vitest.shared.ts"
export default defineConfig({
  plugins: [standardDecoratorPlugin(), tsconfigPaths({ projects: ["./tsconfig.base.json"] })],
  test: { include: ["packages/boot/hmr/tests/${name}.spec.ts"], testTimeout: 60000 }
})
`
  )
  write(spec, readFileSync(join(HOST_DIR, `${name}.spec.ts.txt`), "utf8"))
  try {
    const run = spawnSync(DSH_VITEST, ["run", "--config", config], {
      cwd: DSH_SRC,
      encoding: "utf8",
      env: { ...dshEnv(), ...env, PARITY_OUT: out }
    })
    if (run.status !== 0) throw new Error(run.stdout + run.stderr)
    return JSON.parse(readFileSync(out, "utf8")) as A
  } finally {
    rmSync(join(DSH_SRC, config), { force: true })
    rmSync(spec, { force: true })
    rmSync(dirname(out), { recursive: true, force: true })
  }
}
