import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { bunLayer, layer, ModuleCache, nodeLayer } from "../../../packages/loader/src/ModuleCache.ts"

export type LayerChoice = "bun" | "node" | "auto"

export type LayerReport =
  | { readonly outcome: "ok"; readonly first: string; readonly second: string }
  | { readonly outcome: "failed"; readonly tag: string }
  | { readonly outcome: "crashed"; readonly message: string }

const layerFor = (choice: LayerChoice) => {
  switch (choice) {
    case "bun":
      return bunLayer
    case "node":
      return nodeLayer
    case "auto":
      return layer
  }
}

const readValue = (mod: unknown): string => (mod as { readonly v: string }).v

/**
 * Load a module, rewrite it, invalidate, and load again, using the layer named by `choice`.
 * Reports whether the layer built and reloaded, failed with a typed error, or crashed (defect).
 */
export const runLayerCheck = (choice: LayerChoice): Promise<LayerReport> => {
  const root = mkdtempSync(join(tmpdir(), "etsc-module-cache-layer-"))
  const file = join(root, "mod.mjs")
  writeFileSync(file, "export const v = \"one\"\n")
  const program = Effect.gen(function*() {
    const cache = yield* ModuleCache
    const first = readValue(yield* cache.load(file))
    writeFileSync(file, "export const v = \"two\"\n")
    yield* cache.invalidate([root])
    const second = readValue(yield* cache.load(file))
    return { outcome: "ok", first, second } as const
  }).pipe(
    Effect.provide(layerFor(choice)),
    Effect.catch((error) => Effect.succeed({ outcome: "failed", tag: error._tag } as const)),
    Effect.scoped
  )
  return Effect.runPromise(program)
    .then(
      (report): LayerReport => report,
      (error: unknown): LayerReport => ({
        outcome: "crashed",
        message: error instanceof Error ? error.message : String(error)
      })
    )
    .finally(() => {
      rmSync(root, { recursive: true, force: true })
    })
}

const isEntry = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntry) {
  const choice = process.argv[2]
  if (choice !== "bun" && choice !== "node" && choice !== "auto") {
    process.stderr.write(`Unknown layer "${String(choice)}"\n`)
    process.exitCode = 1
  } else {
    runLayerCheck(choice).then((report) => {
      process.stdout.write(`${JSON.stringify(report)}\n`)
    })
  }
}
