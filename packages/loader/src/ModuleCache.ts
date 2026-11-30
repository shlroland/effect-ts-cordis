import { Context, Effect, Layer, Option, Predicate, Schema, type Scope } from "effect"
import { realpathSync, statSync } from "node:fs"
import * as NodeModule from "node:module"
import { dirname, join, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { messageOf } from "./internal/error.ts"

export type RuntimeKind = "bun" | "node"

export class ModuleLoadError extends Schema.TaggedError<ModuleLoadError>()("ModuleLoadError", {
  path: Schema.String,
  message: Schema.String
}) {}

/** A layer was built on a runtime it does not support, e.g. the Node layer under Bun. */
export class ModuleCacheRuntimeMismatch extends Schema.TaggedError<ModuleCacheRuntimeMismatch>()(
  "ModuleCacheRuntimeMismatch",
  {
    layer: Schema.Literals(["bun", "node"]),
    runtime: Schema.Literals(["bun", "node"]),
    message: Schema.String
  }
) {}

/**
 * Runtime-independent module cache boundary for hot reloading plugins on both Bun and Node.
 *
 * Bun keeps ESM and CJS modules in `require.cache` keyed by canonical real path, and ignores
 * query strings on `file:` URLs. Node separates CJS `require.cache` from its ESM cache, so
 * ESM cache busting goes through `module.registerHooks` appending a generation query param.
 * Neither runtime supports restoring an evicted ESM cache entry on failure reliably across
 * both engines, so rollback is handled by retaining the last cleanly loaded namespace.
 */
export interface ModuleCache {
  readonly runtime: RuntimeKind
  /** Load a module by file path (resolved to its canonical real path). Updates `lastLoaded` on success. */
  readonly load: (filePath: string) => Effect.Effect<unknown, ModuleLoadError>
  /**
   * Invalidate cached modules so the next `load` re-evaluates them from disk.
   * Each target may be a file path or a directory (which invalidates every module under it).
   */
  readonly invalidate: (targets: ReadonlyArray<string>) => Effect.Effect<void>
  /**
   * The last namespace that loaded cleanly for `filePath`.
   * Stays usable after a later `load` fails, giving callers a runtime-independent rollback handle.
   */
  readonly lastLoaded: (filePath: string) => Effect.Effect<Option.Option<unknown>>
}

export const ModuleCache: Context.Service<ModuleCache, ModuleCache> = Context.Service(
  "@etsc/loader/ModuleCache"
)

export const detectRuntime = (): RuntimeKind =>
  Predicate.isNotUndefined((globalThis as { readonly Bun?: unknown }).Bun) ? "bun" : "node"

/** Resolve symlinks along the path (or its nearest existing ancestor) so cache keys match runtime keys. */
const canonicalPath = (target: string): string => {
  const absolute = resolve(target)
  try {
    return realpathSync(absolute)
  } catch {
    const parent = dirname(absolute)
    if (parent === absolute) {
      return absolute
    }
    return join(canonicalPath(parent), absolute.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
  }
}

const isDirectoryTarget = (rawTarget: string, canonical: string): boolean => {
  if (rawTarget.endsWith(sep) || rawTarget.endsWith("/")) {
    return true
  }
  try {
    return statSync(canonical).isDirectory()
  } catch {
    return false
  }
}

const withTrailingSep = (dir: string): string => dir.endsWith(sep) ? dir : `${dir}${sep}`

const commonJsCache = (): Record<string, unknown> => {
  const req = NodeModule.createRequire(import.meta.url)
  return (req.cache ?? {}) as Record<string, unknown>
}

const evictCommonJs = (targets: ReadonlyArray<string>): void => {
  const cache = commonJsCache()
  for (const raw of targets) {
    const real = canonicalPath(raw)
    if (isDirectoryTarget(raw, real)) {
      const prefix = withTrailingSep(real)
      for (const key of Object.keys(cache)) {
        if (key === real || key.startsWith(prefix)) {
          delete cache[key]
        }
      }
    } else {
      delete cache[real]
    }
  }
}

/** Fail with `ModuleCacheRuntimeMismatch` unless the running runtime is `layer`. */
const requireRuntime = (layer: RuntimeKind): Effect.Effect<void, ModuleCacheRuntimeMismatch> => {
  const runtime = detectRuntime()
  return runtime === layer ? Effect.void : Effect.fail(
    new ModuleCacheRuntimeMismatch({
      layer,
      runtime,
      message: `ModuleCache layer "${layer}" cannot run on ${runtime}; use the auto layer (moduleCacheLayer)`
    })
  )
}

const createBunCache = (): ModuleCache => {
  const loadedByPath = new Map<string, unknown>()

  const load: ModuleCache["load"] = (filePath) =>
    Effect.gen(function*() {
      const real = canonicalPath(filePath)
      const href = pathToFileURL(real).href
      const mod = yield* Effect.tryPromise({
        try: () => import(href),
        catch: (cause) => new ModuleLoadError({ path: real, message: messageOf(cause) })
      })
      loadedByPath.set(real, mod)
      return mod
    })

  const invalidate: ModuleCache["invalidate"] = (targets) =>
    Effect.sync(() => {
      evictCommonJs(targets)
    })

  const lastLoaded: ModuleCache["lastLoaded"] = (filePath) =>
    Effect.sync(() => {
      const real = canonicalPath(filePath)
      return loadedByPath.has(real) ? Option.some(loadedByPath.get(real)) : Option.none()
    })

  return { runtime: "bun", load, invalidate, lastLoaded }
}

/**
 * Bun implementation: Bun stores both ESM and CJS entries in `require.cache` under their real path.
 * Deleting the real-path key makes the next `import()` re-evaluate the file from disk.
 * Fails with `ModuleCacheRuntimeMismatch` when not running under Bun.
 */
export const makeBun: Effect.Effect<ModuleCache, ModuleCacheRuntimeMismatch> = Effect.gen(function*() {
  yield* requireRuntime("bun")
  return createBunCache()
})

const VERSION_PARAM = "etsc_v"

/**
 * Node implementation: uses `module.registerHooks` (public Node API) to stamp invalidated file and
 * directory URLs with a monotonic generation query parameter, while also clearing CJS `require.cache`.
 * Hooks are deregistered when the owning Scope closes. Fails with `ModuleCacheRuntimeMismatch`
 * when not running under Node (Bun has no `registerHooks`).
 */
export const makeNode: Effect.Effect<ModuleCache, ModuleCacheRuntimeMismatch, Scope.Scope> = Effect.gen(function*() {
  yield* requireRuntime("node")
  const loadedByPath = new Map<string, unknown>()
  const fileVersions = new Map<string, number>()
  const dirVersions = new Map<string, number>()
  let generation = 0

  const versionFor = (realPath: string): number => {
    let version = fileVersions.get(realPath) ?? 0
    for (const [prefix, dirVersion] of dirVersions) {
      if (dirVersion > version && (realPath === prefix.slice(0, -1) || realPath.startsWith(prefix))) {
        version = dirVersion
      }
    }
    return version
  }

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeModule.registerHooks({
        resolve(specifier, context, nextResolve) {
          const result = nextResolve(specifier, context)
          if (!result.url.startsWith("file:")) {
            return result
          }
          const url = new URL(result.url)
          const real = canonicalPath(fileURLToPath(url))
          const version = versionFor(real)
          if (version === 0) {
            return result
          }
          url.searchParams.set(VERSION_PARAM, String(version))
          return { ...result, url: url.href }
        }
      })
    ),
    (registered) =>
      Effect.sync(() => {
        registered.deregister()
      })
  )

  const load: ModuleCache["load"] = (filePath) =>
    Effect.gen(function*() {
      const real = canonicalPath(filePath)
      const url = pathToFileURL(real)
      const version = versionFor(real)
      if (version > 0) {
        url.searchParams.set(VERSION_PARAM, String(version))
      }
      const mod = yield* Effect.tryPromise({
        try: () => import(url.href),
        catch: (cause) => new ModuleLoadError({ path: real, message: messageOf(cause) })
      })
      loadedByPath.set(real, mod)
      return mod
    })

  const invalidate: ModuleCache["invalidate"] = (targets) =>
    Effect.sync(() => {
      if (targets.length === 0) {
        return
      }
      generation += 1
      for (const raw of targets) {
        const real = canonicalPath(raw)
        if (isDirectoryTarget(raw, real)) {
          dirVersions.set(withTrailingSep(real), generation)
        } else {
          fileVersions.set(real, generation)
        }
      }
      evictCommonJs(targets)
    })

  const lastLoaded: ModuleCache["lastLoaded"] = (filePath) =>
    Effect.sync(() => {
      const real = canonicalPath(filePath)
      return loadedByPath.has(real) ? Option.some(loadedByPath.get(real)) : Option.none()
    })

  return { runtime: "node", load, invalidate, lastLoaded } satisfies ModuleCache
})

/** Create a ModuleCache matching the active runtime (Bun or Node). */
/**
 * The implementation for the running runtime. It cannot mismatch, because it picks by `detectRuntime`, so a
 * mismatch here would be a bug and is a defect rather than a typed error.
 */
export const make: Effect.Effect<ModuleCache, never, Scope.Scope> = Effect.suspend(() =>
  detectRuntime() === "bun" ? makeBun : makeNode
).pipe(Effect.orDie)

/** Bun-only layer. Building it under Node fails with `ModuleCacheRuntimeMismatch`. */
export const bunLayer: Layer.Layer<ModuleCache, ModuleCacheRuntimeMismatch> = Layer.effect(ModuleCache, makeBun)
/** Node-only layer. Building it under Bun fails with `ModuleCacheRuntimeMismatch`. */
export const nodeLayer: Layer.Layer<ModuleCache, ModuleCacheRuntimeMismatch> = Layer.effect(ModuleCache, makeNode)
/** Runtime-selecting layer. Use this unless a test needs a specific implementation. */
export const layer: Layer.Layer<ModuleCache> = Layer.effect(ModuleCache, make)
