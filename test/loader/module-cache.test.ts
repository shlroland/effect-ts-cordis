import { ModuleCache, moduleCacheLayer } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ContractReport, runModuleCacheContract } from "./fixtures/module-cache-contract.ts"
import type { LayerChoice, LayerReport } from "./fixtures/module-cache-layer-check.ts"

const expectedBehavior = {
  singleFile: {
    initial: "one",
    cached: "one",
    afterInvalidate: "two"
  },
  symlink: {
    initial: "link-1",
    afterInvalidate: "link-2"
  },
  dependencyChain: {
    initial: "one",
    afterDepOnly: "one",
    afterEntryOnly: "one",
    afterBoth: "two",
    afterDirInvalidate: "three"
  },
  rollback: {
    initial: "good-1",
    errorTag: "ModuleLoadError",
    lastLoadedAfterFailure: "good-1",
    afterRecovery: "good-2",
    lastLoadedAfterRecovery: "good-2"
  },
  cjs: {
    initial: "cjs-1",
    afterInvalidate: "cjs-2"
  }
}

describe("ModuleCache", () => {
  test("passes the hot-reload cache contract on Bun", async () => {
    const report = await runModuleCacheContract()
    expect(report).toEqual({
      runtime: "bun",
      ...expectedBehavior
    })
  })

  test("reloads a TypeScript plugin module and its relative dependency on Bun", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-module-cache-ts-"))
    const dep = join(dir, "dep.ts")
    const entry = join(dir, "plugin.ts")
    writeFileSync(dep, "export const label: string = \"v1\"\n")
    writeFileSync(entry, "import { label } from \"./dep.ts\"\nexport const plugin = () => label\n")
    try {
      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const cache = yield* ModuleCache
          const first = (yield* cache.load(entry)) as { readonly plugin: () => string }
          writeFileSync(dep, "export const label: string = \"v2\"\n")
          yield* cache.invalidate([dir])
          const second = (yield* cache.load(entry)) as { readonly plugin: () => string }
          return [first.plugin(), second.plugin()] as const
        }).pipe(Effect.provide(moduleCacheLayer), Effect.scoped)
      )
      expect(result).toEqual(["v1", "v2"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("passes the same hot-reload cache contract on Node", () => {
    const script = join(import.meta.dir, "fixtures/module-cache-contract.ts")
    const run = spawnSync("node", [script], { encoding: "utf8" })
    if (run.error !== undefined) {
      throw run.error
    }
    expect(run.stderr).toBe("")
    expect(run.status).toBe(0)
    const report = JSON.parse(run.stdout) as ContractReport
    expect(report).toEqual({
      runtime: "node",
      ...expectedBehavior
    })
  })
})

const runLayerCheckIn = (runtime: "bun" | "node", choice: LayerChoice): LayerReport => {
  const script = join(import.meta.dir, "fixtures/module-cache-layer-check.ts")
  const command = runtime === "bun" ? process.execPath : "node"
  const run = spawnSync(command, [script, choice], { encoding: "utf8" })
  if (run.error !== undefined) {
    throw run.error
  }
  expect(run.stderr).toBe("")
  expect(run.status).toBe(0)
  return JSON.parse(run.stdout) as LayerReport
}

const reloadedOk: LayerReport = { outcome: "ok", first: "one", second: "two" }

describe("ModuleCache layers", () => {
  test("the matching layer and the auto layer reload a module on each runtime", () => {
    expect(runLayerCheckIn("bun", "bun")).toEqual(reloadedOk)
    expect(runLayerCheckIn("bun", "auto")).toEqual(reloadedOk)
    expect(runLayerCheckIn("node", "node")).toEqual(reloadedOk)
    expect(runLayerCheckIn("node", "auto")).toEqual(reloadedOk)
  })

  test("a layer for the other runtime fails with a typed error, not a crash or a stale module", () => {
    expect(runLayerCheckIn("bun", "node")).toEqual({ outcome: "failed", tag: "ModuleCacheRuntimeMismatch" })
    expect(runLayerCheckIn("node", "bun")).toEqual({ outcome: "failed", tag: "ModuleCacheRuntimeMismatch" })
  })
})
