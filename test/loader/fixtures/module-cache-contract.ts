import { Effect, Option } from "effect"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  layer as moduleCacheLayer,
  ModuleCache,
  ModuleLoadError,
  type RuntimeKind
} from "../../../packages/loader/src/ModuleCache.ts"

export interface ContractReport {
  readonly runtime: RuntimeKind
  readonly singleFile: {
    readonly initial: string
    readonly cached: string
    readonly afterInvalidate: string
  }
  readonly symlink: {
    readonly initial: string
    readonly afterInvalidate: string
  }
  readonly dependencyChain: {
    readonly initial: string
    readonly afterDepOnly: string
    readonly afterEntryOnly: string
    readonly afterBoth: string
    readonly afterDirInvalidate: string
  }
  readonly rollback: {
    readonly initial: string
    readonly errorTag: string
    readonly lastLoadedAfterFailure: string
    readonly afterRecovery: string
    readonly lastLoadedAfterRecovery: string
  }
  readonly cjs: {
    readonly initial: string
    readonly afterInvalidate: string
  }
}

const readValue = (mod: unknown, key: string): string => {
  if (typeof mod === "object" && mod !== null && key in mod) {
    const value = (mod as Record<string, unknown>)[key]
    if (typeof value === "string") {
      return value
    }
    if (typeof value === "function") {
      const result = (value as () => unknown)()
      if (typeof result === "string") {
        return result
      }
    }
  }
  throw new Error(`Expected string or string-returning function at "${key}"`)
}

const readCjsValue = (mod: unknown, key: string): string => {
  if (typeof mod === "object" && mod !== null && "default" in mod) {
    const def = (mod as { readonly default: unknown }).default
    if (typeof def === "object" && def !== null && key in def) {
      return readValue(def, key)
    }
  }
  return readValue(mod, key)
}

export const runModuleCacheContract = (): Promise<ContractReport> => {
  const root = mkdtempSync(join(tmpdir(), "etsc-module-cache-"))
  const program = Effect.gen(function*() {
    const cache = yield* ModuleCache

    // 1. Single ESM file reload
    const singleFile = join(root, "single.mjs")
    writeFileSync(singleFile, "export const v = \"one\"\n")
    const singleInitial = readValue(yield* cache.load(singleFile), "v")
    writeFileSync(singleFile, "export const v = \"two\"\n")
    const singleCached = readValue(yield* cache.load(singleFile), "v")
    yield* cache.invalidate([singleFile])
    const singleAfter = readValue(yield* cache.load(singleFile), "v")

    // 2. Symlink path resolves to canonical real path
    const realDir = join(root, "real-pkg")
    const linkDir = join(root, "link-pkg")
    mkdirSync(realDir, { recursive: true })
    symlinkSync(realDir, linkDir)
    const targetFile = join(realDir, "mod.mjs")
    const viaLink = join(linkDir, "mod.mjs")
    writeFileSync(targetFile, "export const v = \"link-1\"\n")
    const linkInitial = readValue(yield* cache.load(viaLink), "v")
    writeFileSync(targetFile, "export const v = \"link-2\"\n")
    yield* cache.invalidate([viaLink])
    const linkAfter = readValue(yield* cache.load(viaLink), "v")

    // 3. Dependency chain: entry -> ./dep.mjs
    const chainDir = join(root, "chain")
    mkdirSync(chainDir, { recursive: true })
    const depFile = join(chainDir, "dep.mjs")
    const entryFile = join(chainDir, "entry.mjs")
    writeFileSync(depFile, "export const dep = \"one\"\n")
    writeFileSync(entryFile, "import { dep } from \"./dep.mjs\"\nexport const read = () => dep\n")
    const chainInitial = readValue(yield* cache.load(entryFile), "read")

    writeFileSync(depFile, "export const dep = \"two\"\n")
    yield* cache.invalidate([depFile])
    const afterDepOnly = readValue(yield* cache.load(entryFile), "read")

    const chainEntryOnlyDir = join(root, "chain-entry-only")
    mkdirSync(chainEntryOnlyDir, { recursive: true })
    const dep2 = join(chainEntryOnlyDir, "dep.mjs")
    const entry2 = join(chainEntryOnlyDir, "entry.mjs")
    writeFileSync(dep2, "export const dep = \"one\"\n")
    writeFileSync(entry2, "import { dep } from \"./dep.mjs\"\nexport const read = () => dep\n")
    yield* cache.load(entry2)
    writeFileSync(dep2, "export const dep = \"two\"\n")
    yield* cache.invalidate([entry2])
    const afterEntryOnly = readValue(yield* cache.load(entry2), "read")

    yield* cache.invalidate([depFile, entryFile])
    const afterBoth = readValue(yield* cache.load(entryFile), "read")

    writeFileSync(depFile, "export const dep = \"three\"\n")
    yield* cache.invalidate([chainDir])
    const afterDirInvalidate = readValue(yield* cache.load(entryFile), "read")

    // 4. Rollback via lastLoaded when a reload throws
    const rbFile = join(root, "rollback.mjs")
    writeFileSync(rbFile, "export const v = \"good-1\"\nexport const run = () => v\n")
    const rbInitial = readValue(yield* cache.load(rbFile), "run")
    writeFileSync(rbFile, "throw new Error(\"boom\")\n")
    yield* cache.invalidate([rbFile])
    const error = yield* Effect.flip(cache.load(rbFile))
    if (!(error instanceof ModuleLoadError)) {
      throw new Error(`Expected ModuleLoadError, got ${String(error)}`)
    }
    const kept = yield* cache.lastLoaded(rbFile)
    const lastLoadedAfterFailure = Option.isSome(kept) ? readValue(kept.value, "run") : "missing"

    writeFileSync(rbFile, "export const v = \"good-2\"\nexport const run = () => v\n")
    yield* cache.invalidate([rbFile])
    const afterRecovery = readValue(yield* cache.load(rbFile), "run")
    const updated = yield* cache.lastLoaded(rbFile)
    const lastLoadedAfterRecovery = Option.isSome(updated) ? readValue(updated.value, "run") : "missing"

    // 5. CommonJS reload
    const cjsFile = join(root, "mod.cjs")
    writeFileSync(cjsFile, "module.exports = { v: \"cjs-1\" }\n")
    const cjsInitial = readCjsValue(yield* cache.load(cjsFile), "v")
    writeFileSync(cjsFile, "module.exports = { v: \"cjs-2\" }\n")
    yield* cache.invalidate([cjsFile])
    const cjsAfter = readCjsValue(yield* cache.load(cjsFile), "v")

    return {
      runtime: cache.runtime,
      singleFile: {
        initial: singleInitial,
        cached: singleCached,
        afterInvalidate: singleAfter
      },
      symlink: {
        initial: linkInitial,
        afterInvalidate: linkAfter
      },
      dependencyChain: {
        initial: chainInitial,
        afterDepOnly,
        afterEntryOnly,
        afterBoth,
        afterDirInvalidate
      },
      rollback: {
        initial: rbInitial,
        errorTag: error._tag,
        lastLoadedAfterFailure,
        afterRecovery,
        lastLoadedAfterRecovery
      },
      cjs: {
        initial: cjsInitial,
        afterInvalidate: cjsAfter
      }
    } satisfies ContractReport
  }).pipe(Effect.provide(moduleCacheLayer), Effect.scoped)

  return Effect.runPromise(program).finally(() => {
    rmSync(root, { recursive: true, force: true })
  })
}

const isEntry = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]
if (isEntry) {
  runModuleCacheContract().then(
    (report) => {
      process.stdout.write(`${JSON.stringify(report)}\n`)
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  )
}
