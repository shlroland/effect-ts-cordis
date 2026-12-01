import { App, EngineContext, Events, Instance, Plugin, Registry } from "@etsc/core"
import { Cause, Deferred, Effect, FileSystem, Option, Predicate, Queue, Ref, Stream, SubscriptionRef } from "effect"
import { join, sep } from "node:path"
import {
  evaluate,
  ExpressionError,
  type ExpressionScope,
  interpolate,
  isJsExpr,
  makeScope,
  type ProfileContext
} from "./Expression.ts"
import { messageOf } from "./internal/error.ts"
import { layer } from "./Live.ts"
import { readProfileLayers } from "./Manifest.ts"
import { make as makeModuleCache, ModuleCache } from "./ModuleCache.ts"
import { applyPatches, type Entry, type Patch, type PatchWarning } from "./Patch.ts"
import { loadPlugin, type PluginModuleError } from "./PluginModule.ts"

/** A mounted entry after `!!js` is resolved. `disabled` is gone because a disabled entry never reaches a factory. */
export interface ResolvedEntry {
  readonly id: string
  readonly name: string
  readonly config?: unknown
}

export type PluginFactory = (entry: ResolvedEntry) => Plugin.PluginGraph<any, any, any>

export type UnknownPlugin = {
  readonly _tag: "UnknownPlugin"
  readonly id: string
  readonly name: string
}

export interface LoadedProfile {
  readonly launched: App.Launched
  /** The composed entries with `!!js` unresolved, so a caller can write them back. */
  readonly entries: ReadonlyArray<Entry>
  readonly warnings: ReadonlyArray<PatchWarning>
  readonly unknown: ReadonlyArray<UnknownPlugin>
  /**
   * Entries that were not mounted because an expression in them threw. Each one fails alone; the rest of the profile
   * mounts. A group that fails takes its children with it.
   */
  readonly failed: ReadonlyArray<ExpressionError>
  /** What was mounted for each entry id. An equal fingerprint keeps that instance across a reload. */
  readonly fingerprints: ReadonlyMap<string, string>
  /** The module cache that loaded this profile's plugins. `reloadProfile` invalidates through it. */
  readonly moduleCache: ModuleCache
  /** What is mounted for each entry id. A reload mounts one of these again when its replacement fails to activate. */
  readonly mounts: ReadonlyMap<string, MountSlot>
  /** Replacements the last reload could not activate. Each one was rolled back, so the profile is still usable. */
  readonly rolledBack: ReadonlyArray<ActivationFailure>
}

export interface ActivationFailure {
  readonly id: string
  readonly name: string
  /** Why the replacement did not become active. */
  readonly message: string
  /** `true` when the previous plugin was mounted again. `false` when there was none, or it failed to mount as well. */
  readonly restored: boolean
}

const compose = (base: ReadonlyArray<Entry>, layers: ReadonlyArray<ReadonlyArray<Patch>>) => {
  let entries = base
  const warnings: Array<PatchWarning> = []
  for (const layer of layers) {
    const applied = applyPatches(entries, layer)
    entries = applied.entries
    warnings.push(...applied.warnings)
  }
  return { entries, warnings }
}

const resolveExpression = <A>(id: string, field: ExpressionError["field"], resolve: () => A) =>
  Effect.try({
    try: resolve,
    catch: (cause) => new ExpressionError({ id, field, message: messageOf(cause) })
  })

const isDisabled = (scope: ExpressionScope, entry: Entry) => {
  const { disabled } = entry
  return isJsExpr(disabled)
    ? resolveExpression(entry.id, "disabled", () => Boolean(evaluate(scope, disabled.__jsExpr)))
    : Effect.succeed(disabled === true)
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value) ? value : undefined

const injectNames = (inject: unknown): ReadonlyArray<string> => {
  if (Array.isArray(inject)) {
    return inject.filter(Predicate.isString)
  }
  const record = recordOf(inject)
  return record === undefined ? [] : Object.keys(record)
}

const fragmentsOf = (value: unknown): ReadonlyArray<readonly [string, EngineContext.InterceptFragment]> => {
  const record = recordOf(value)
  if (record === undefined) {
    return []
  }
  const fragments: Array<readonly [string, EngineContext.InterceptFragment]> = []
  for (const [name, fragment] of Object.entries(record)) {
    const fields = recordOf(fragment)
    if (fields !== undefined) {
      fragments.push([name, fields])
    }
  }
  return fragments
}

/** `true` is this entry's private room. A string is a shared room. Anything else leaves the service outside. */
const applyIsolate = (ctx: EngineContext.EngineContext, entry: Entry): EngineContext.EngineContext => {
  let next = ctx
  for (const [name, label] of Object.entries(recordOf(entry.isolate) ?? {})) {
    if (label === true) {
      next = EngineContext.isolate(next, name, Symbol.for(`etsc/profile/${entry.id}/${name}`))
    } else if (Predicate.isString(label) && label.length > 0) {
      next = EngineContext.isolate(next, name, label)
    }
  }
  return next
}

const applyFragments = (
  ctx: EngineContext.EngineContext,
  fragments: ReadonlyArray<readonly [string, EngineContext.InterceptFragment]>
): EngineContext.EngineContext => {
  let next = ctx
  for (const [name, fragment] of fragments) {
    next = EngineContext.intercept(next, name, fragment)
  }
  return next
}

const deriveContext = (parent: EngineContext.EngineContext, entry: Entry): EngineContext.EngineContext =>
  applyFragments(
    applyFragments(applyIsolate(parent, entry), fragmentsOf(entry.intercept)),
    fragmentsOf(entry.inject)
  )

const gateInject = (
  graph: Plugin.PluginGraph<any, any, any>,
  names: ReadonlyArray<string>
): Plugin.PluginGraph<any, any, any> => {
  const node = graph.nodes[0]
  if (names.length === 0 || graph.nodes.length !== 1 || node === undefined) {
    return graph
  }
  const covered = new Set([
    ...node.requirements.map((tag) => tag.pluginKey),
    ...node.provides.map((tag) => tag.pluginKey)
  ])
  const extra = names.filter((name) => !covered.has(name)).map((name) => Plugin.service<unknown>(name))
  return extra.length === 0 ? graph : Plugin.requires(graph, extra)
}

/** An instance that did not become active: the status it settled in, and the reason as a message. */
type Inactive = { readonly status: Instance.InstanceStatus; readonly reason: string }

/**
 * Wait for `instance` to settle. `None` means it became active. Otherwise the result says why it did not: the cause it
 * failed with, when it failed with one, and the status otherwise. The full cause is logged as well.
 */
const activationReason = (instance: Instance.Instance) =>
  Effect.gen(function*() {
    const settled = yield* Stream.runHead(instance.states.pipe(
      Stream.filter(({ status }) => status === "Active" || status === "Failed" || status === "Disposed")
    )).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError((cause) =>
        Cause.isTimeoutError(cause)
          ? new App.LaunchTimeout({ name: instance.name, within: "5 seconds" })
          : cause
      )
    )
    if (settled._tag === "Some" && settled.value.status === "Active") {
      return Option.none<Inactive>()
    }
    const status = settled._tag === "Some" ? settled.value.status : "Pending"
    if (settled._tag === "Some" && Option.isSome(settled.value.failure)) {
      const cause = settled.value.failure.value
      yield* Effect.logWarning(cause)
      return Option.some({ status, reason: messageOf(Cause.squash(cause)) })
    }
    return Option.some({ status, reason: `${instance.name} ended ${status}` })
  })

/** Fail with `ChildFailed` unless `instance` becomes active. Used where a failure should end the whole load. */
const awaitActive = (instance: Instance.Instance) =>
  Effect.gen(function*() {
    const failed = yield* activationReason(instance)
    if (Option.isSome(failed)) {
      return yield* new App.ChildFailed({ name: instance.name, status: failed.value.status })
    }
  })

type ProfileOptions = {
  /** Entries from `cordis.yml`. Patches apply on top of this list. */
  readonly base?: ReadonlyArray<Entry>
  readonly layers: ReadonlyArray<ReadonlyArray<Patch>>
  /** Explicit factories. A name found here is not loaded from its package. */
  readonly catalog?: ReadonlyMap<string, PluginFactory>
  /** Package name to directory, usually from `resolvePackageDirs`. */
  readonly packageDirs?: ReadonlyMap<string, string>
  readonly name?: string
  /** What `ctx.get("profileContext")` returns in a `!!js` expression. Absent means the profile reports nothing. */
  readonly profileContext?: ProfileContext
  /** Base of `dshHomePath` in a `!!js` expression. Defaults to `$DSH_HOME`, then `~/.dsh`. */
  readonly dshHome?: string
}

const planSlots = Effect.fnUntraced(function*(options: ProfileOptions) {
  const composed = compose(options.base ?? [], options.layers)
  const scope = makeScope({ profileContext: options.profileContext, dshHome: options.dshHome })
  const unknown: Array<UnknownPlugin> = []
  const failed: Array<ExpressionError> = []
  const mounted: Array<MountSlot> = []
  // An expression that throws ends that entry alone. Any other error still fails the whole plan.
  const isolate = <A, R>(effect: Effect.Effect<A, ExpressionError | PluginModuleError, R>) =>
    effect.pipe(Effect.catch((error) =>
      error instanceof ExpressionError
        ? Effect.sync(() => {
          failed.push(error)
        })
        : Effect.fail(error)
    ))
  const visit: (
    entry: Entry,
    parent: EngineContext.EngineContext,
    parentInject: ReadonlyArray<string>,
    inherited: Inherited
  ) => Effect.Effect<void, ExpressionError | PluginModuleError, ModuleCache> = Effect.fnUntraced(
    function*(entry, parent, parentInject, inherited) {
      if (yield* isDisabled(scope, entry)) {
        return
      }
      const context = deriveContext(parent, entry)
      const inject = [...parentInject, ...injectNames(entry.inject)]
      const nextInherited = [...inherited, specOf(entry)]
      if (entry.group === true) {
        if (Array.isArray(entry.config)) {
          for (const child of entry.config) {
            if (Predicate.isObject(child) && Predicate.isString(child.id) && Predicate.isString(child.name)) {
              yield* isolate(visit(child as Entry, context, inject, nextInherited))
            }
          }
        }
        return
      }
      const listed = options.catalog?.get(entry.name)
      const dir = options.packageDirs?.get(entry.name)
      const factory = listed ?? (dir === undefined ? undefined : yield* loadPlugin(dir))
      if (Predicate.isUndefined(factory)) {
        unknown.push({ _tag: "UnknownPlugin", id: entry.id, name: entry.name })
        return
      }
      const rawConfig = entry.config
      const config = Predicate.isUndefined(rawConfig)
        ? undefined
        : yield* resolveExpression(entry.id, "config", () => interpolate(scope, rawConfig))
      mounted.push({
        id: entry.id,
        name: entry.name,
        dir,
        fingerprint: JSON.stringify({
          name: entry.name,
          config: config ?? null,
          inject,
          inherited: nextInherited
        }),
        context,
        graph: gateInject(
          factory({ id: entry.id, name: entry.name, ...(Predicate.isUndefined(config) ? {} : { config }) }),
          inject
        )
      })
    }
  )
  const rootContext = EngineContext.make()
  for (const entry of composed.entries) {
    yield* isolate(visit(entry, rootContext, [], []))
  }
  return { composed, mounted, unknown, failed }
})

export const loadProfile = Effect.fnUntraced(function*(options: ProfileOptions) {
  const moduleCache = yield* makeModuleCache
  const planned = yield* planSlots(options).pipe(Effect.provideService(ModuleCache, moduleCache))
  const launched = yield* mountAll(planned.mounted, options.name ?? "profile")
  return profileFrom(planned, planned.mounted, launched, moduleCache, [])
})

/** `mounted` is what is running, which differs from `planned.mounted` where a reload rolled a replacement back. */
const profileFrom = (
  planned: {
    readonly composed: ReturnType<typeof compose>
    readonly unknown: ReadonlyArray<UnknownPlugin>
    readonly failed: ReadonlyArray<ExpressionError>
  },
  mounted: ReadonlyArray<MountSlot>,
  launched: App.Launched,
  moduleCache: ModuleCache,
  rolledBack: ReadonlyArray<ActivationFailure>
): LoadedProfile => ({
  launched,
  entries: planned.composed.entries,
  warnings: planned.composed.warnings,
  unknown: planned.unknown,
  failed: planned.failed,
  fingerprints: new Map(mounted.map((slot) => [slot.id, slot.fingerprint])),
  moduleCache,
  mounts: new Map(mounted.map((slot) => [slot.id, slot])),
  rolledBack
})

/**
 * Mount `slot` under the profile root and wait until its plugins are active. `Some` carries the reason the first
 * inactive plugin gave; `None` means every plugin became active. Mounting itself can still fail with an error.
 */
const mountSlot = (launched: App.Launched, slot: MountSlot) =>
  Effect.gen(function*() {
    yield* Instance.use(slot.graph, {
      name: slot.id,
      parent: launched.root,
      context: slot.context,
      events: launched.events
    }).pipe(Effect.provideService(Registry.Registry, launched.registry))
    const mounted = (yield* launched.root.children).find((child) => child.name === slot.id)
    if (mounted === undefined) {
      return Option.none<string>()
    }
    for (const plugin of yield* mounted.children) {
      const inactive = yield* activationReason(plugin)
      if (Option.isSome(inactive)) {
        return Option.some(inactive.value.reason)
      }
    }
    return Option.none<string>()
  })

/** A message for an error from mounting, where a plugin's own reason is not in hand. */
const describeError = (error: unknown): string =>
  error instanceof App.LaunchTimeout ? `${error.name} did not become active within ${error.within}` : messageOf(error)

const disposeSlot = (launched: App.Launched, id: string) =>
  Effect.gen(function*() {
    const child = (yield* launched.root.children).find((item) => item.name === id)
    if (child !== undefined) {
      yield* Instance.dispose(child).pipe(Effect.provideService(Registry.Registry, launched.registry))
    }
  })

/** `true` when `file` is `dir` itself or lies under it. */
const within = (file: string, dir: string) => file === dir || file.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`)

/**
 * Re-plan and remount against `current`. `changed` lists the files that changed on disk since `current` was built.
 * A plugin package with a changed file is invalidated as a whole, so its dependencies re-evaluate, and it is remounted
 * even when its patch entry did not change.
 */
export const reloadProfile = Effect.fnUntraced(function*(
  current: LoadedProfile,
  options: ProfileOptions,
  changed: ReadonlyArray<string> = []
) {
  const changedPackage = (dir: string | undefined) => dir !== undefined && changed.some((file) => within(file, dir))
  const changedDirs = [...(options.packageDirs?.values() ?? [])].filter(changedPackage)
  yield* current.moduleCache.invalidate([...changed, ...changedDirs])
  // A plugin that cannot be imported fails here, before anything is unmounted, so the running plugins stay as they are.
  const planned = yield* planSlots(options).pipe(Effect.provideService(ModuleCache, current.moduleCache))
  const launched = current.launched
  const children = yield* launched.root.children
  const stale = children.filter((child) => {
    const slot = planned.mounted.find((item) => item.id === child.name)
    return slot === undefined || slot.fingerprint !== current.fingerprints.get(child.name) || changedPackage(slot.dir)
  })
  for (const child of stale) {
    yield* Instance.dispose(child).pipe(Effect.provideService(Registry.Registry, launched.registry))
  }
  const live = new Set((yield* launched.root.children).map((child) => child.name))
  // What is running once this reload is done: the replacements that activated, and the previous plugin where one did not.
  const running: Array<MountSlot> = []
  const rolledBack: Array<ActivationFailure> = []
  for (const slot of planned.mounted) {
    if (live.has(slot.id) && current.fingerprints.get(slot.id) === slot.fingerprint && !changedPackage(slot.dir)) {
      running.push(current.mounts.get(slot.id) ?? slot)
      continue
    }
    const failure = yield* mountSlot(launched, slot).pipe(
      Effect.catch((error) => Effect.succeed(Option.some(describeError(error))))
    )
    if (Option.isNone(failure)) {
      running.push(slot)
      continue
    }
    // Like DSH, a replacement that fails to start is removed and the previous implementation starts again.
    yield* disposeSlot(launched, slot.id)
    const previous = current.mounts.get(slot.id)
    let restored = false
    if (previous !== undefined) {
      const again = yield* mountSlot(launched, previous).pipe(
        Effect.catch((error) => Effect.succeed(Option.some(describeError(error))))
      )
      restored = Option.isNone(again)
      if (restored) {
        running.push(previous)
      } else {
        yield* disposeSlot(launched, slot.id)
      }
    }
    rolledBack.push({ id: slot.id, name: slot.name, message: failure.value, restored })
  }
  return profileFrom(planned, running, launched, current.moduleCache, rolledBack)
})

export const watchProfile = (
  options: ProfileOptions & {
    readonly dir: string
    readonly installAnchor?: string
    readonly resolveBundle?: (packageName: string) => string | undefined
  }
) => watchBody(options).pipe(Effect.provide(layer))

const samePaths = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((path, index) => path === right[index])

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|json)$/
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"])

/** `relative` is a module or manifest file below a plugin package, and not inside `node_modules` or `.git`. */
const isPluginSource = (relative: string) =>
  SOURCE_FILE.test(relative) && !relative.split(/[\\/]/).some((segment) => SKIPPED_DIRECTORIES.has(segment))

/** Completed once every watcher in one generation has been installed, or has failed to install. */
type WatchLatch = {
  left: number
  readonly gate: Deferred.Deferred<void>
}

const watchFile = (
  fs: FileSystem.FileSystem,
  file: string,
  generation: WatchLatch,
  signal: (generation: WatchLatch) => void
) => {
  let opened = false
  return fs.watch(file, {
    onReady() {
      opened = true
      signal(generation)
    }
  }).pipe(
    Stream.map(() => file),
    Stream.catchCause(() => {
      if (!opened) signal(generation)
      return Stream.empty
    })
  )
}

/**
 * Source files that change anywhere below a plugin package, as absolute paths. This covers the entry and the files it
 * imports. A package that cannot be watched is skipped, so it cannot end the watcher for the rest of the profile.
 */
const watchPackage = (
  fs: FileSystem.FileSystem,
  dir: string,
  generation: WatchLatch,
  signal: (generation: WatchLatch) => void
) => {
  let opened = false
  return fs.watch(dir, {
    recursive: true,
    onReady() {
      opened = true
      signal(generation)
    }
  }).pipe(
    Stream.filter((event) => isPluginSource(event.path)),
    Stream.map((event) => join(dir, event.path)),
    Stream.catchCause(() => {
      if (!opened) signal(generation)
      return Stream.empty
    })
  )
}

const watchBody = Effect.fnUntraced(function*(
  options: ProfileOptions & {
    readonly dir: string
    readonly installAnchor?: string
    readonly resolveBundle?: (packageName: string) => string | undefined
  }
) {
  const fs = yield* FileSystem.FileSystem
  const read = readProfileLayers({
    dir: options.dir,
    ...(options.installAnchor === undefined ? {} : { installAnchor: options.installAnchor }),
    ...(options.resolveBundle === undefined ? {} : { resolveBundle: options.resolveBundle })
  })
  const first = yield* read
  const current = yield* Ref.make(
    yield* loadProfile({ ...options, base: first.base, layers: first.layers })
  )
  const watched = yield* SubscriptionRef.make(first.watched)
  const pluginDirs = [...new Set(options.packageDirs?.values() ?? [])]
  // Files that changed since the last reload. Events inside one debounce window are batched, so none is lost.
  const pending = yield* Ref.make<ReadonlyArray<string>>([])
  const ticks = yield* Queue.unbounded<void>()
  // The reload runs on its own fiber, so switching `watched` (which interrupts the file watchers) cannot cancel it.
  let latch: WatchLatch | undefined
  const signal = (generation: WatchLatch) => {
    if (latch !== generation) return
    generation.left -= 1
    if (generation.left === 0) Deferred.doneUnsafe(generation.gate, Effect.void)
  }
  const arm = (count: number) =>
    Effect.sync(() => {
      const gate = Deferred.makeUnsafe<void>()
      const generation: WatchLatch = { left: count, gate }
      latch = generation
      if (count === 0) Deferred.doneUnsafe(gate, Effect.void)
      return gate
    })
  const ready = yield* arm(first.watched.length + pluginDirs.length)
  yield* Effect.forkScoped(
    SubscriptionRef.changes(watched).pipe(
      Stream.switchMap((paths) => {
        const generation = latch
        if (generation === undefined) return Stream.empty
        return Stream.mergeAll([
          ...paths.map((file) => watchFile(fs, file, generation, signal)),
          ...pluginDirs.map((dir) => watchPackage(fs, dir, generation, signal))
        ], { concurrency: "unbounded" })
      }),
      Stream.tap((file) => Ref.update(pending, (files) => files.includes(file) ? files : [...files, file])),
      Stream.debounce("30 millis"),
      Stream.runForEach(() => Queue.offer(ticks, undefined))
    )
  )
  yield* Effect.forkScoped(
    Stream.fromQueue(ticks).pipe(
      Stream.runForEach(() =>
        Effect.gen(function*() {
          const changed = yield* Ref.getAndSet(pending, [])
          let next = yield* read
          const previousPaths = yield* SubscriptionRef.get(watched)
          // Attach the new paths before the reloaded profile is visible, then read again so a write that landed
          // while the watchers were switching is still applied.
          if (!samePaths(previousPaths, next.watched)) {
            const gate = yield* arm(next.watched.length + pluginDirs.length)
            yield* SubscriptionRef.set(watched, next.watched)
            yield* Deferred.await(gate)
            next = yield* read
          }
          const previous = yield* Ref.get(current)
          const reloaded = yield* reloadProfile(previous, {
            ...options,
            base: next.base,
            layers: next.layers
          }, changed).pipe(
            Effect.catch((cause) => Effect.logError(cause).pipe(Effect.as(previous)))
          )
          yield* Ref.set(current, reloaded)
          for (const failure of reloaded.rolledBack) {
            yield* Effect.logWarning(
              `plugin ${failure.name} (${failure.id}) failed to activate; ${
                failure.restored ? "the previous version is running again" : "it is not running"
              }: ${failure.message}`
            )
          }
          if ((yield* Ref.get(pending)).length > 0) yield* Queue.offer(ticks, undefined)
        }).pipe(Effect.catch((cause) => Effect.logError(cause)))
      )
    )
  )
  // Return only once the first watchers are installed, so a write cannot land before anything is listening.
  yield* Deferred.await(ready)
  return current
})

export type MountSlot = {
  readonly id: string
  readonly name: string
  readonly fingerprint: string
  readonly graph: Plugin.PluginGraph<any, any, any>
  readonly context: EngineContext.EngineContext
  /** The package directory the plugin was loaded from, or `undefined` for a catalog factory. */
  readonly dir: string | undefined
}

type Inherited = ReadonlyArray<{
  readonly isolate: unknown
  readonly intercept: unknown
  readonly inject: unknown
}>

const specOf = (entry: Entry) => ({
  isolate: entry.isolate ?? null,
  intercept: entry.intercept ?? null,
  inject: entry.inject ?? null
})

const mountAll = (
  mounted: ReadonlyArray<MountSlot>,
  name: string
) =>
  Effect.gen(function*() {
    const registry = yield* Registry.Registry
    const events = yield* Events.make()
    const root = yield* Instance.make({ name })
    const engineContext = EngineContext.make()
    for (const item of mounted) {
      yield* Instance.use(item.graph, {
        name: item.id,
        parent: root,
        context: item.context,
        events
      })
    }
    const children = yield* root.children
    for (const child of children) {
      const plugins = yield* child.children
      for (const plugin of plugins) {
        yield* awaitActive(plugin)
      }
    }
    yield* Effect.addFinalizer(() => Instance.dispose(root).pipe(Effect.provideService(Registry.Registry, registry)))
    return { root, registry, events, engineContext } satisfies App.Launched
  }).pipe(Effect.provide(Registry.layer))
