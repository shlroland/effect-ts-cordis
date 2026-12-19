import { App, Cordis, Events, Instance, Logger, MountSettings, Plugin, Registry } from "@etsc/core"
import {
  Cause,
  Context,
  Deferred,
  type Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Predicate,
  Queue,
  Ref,
  Scope,
  Stream,
  SubscriptionRef,
  Unify
} from "effect"
import { createHash } from "node:crypto"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import {
  evaluate,
  ExpressionError,
  type ExpressionScope,
  hasJsExpr,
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
import { loadPlugin, type PluginExport, type PluginModuleError } from "./PluginModule.ts"
import { readTomlProfile } from "./TomlProfile.ts"

/** A mounted entry after `!!js` is resolved. `disabled` is gone because a disabled entry never reaches a factory. */
export interface ResolvedEntry {
  readonly id: string
  readonly name: string
  readonly config?: unknown
}

export type PluginFactory = (entry: ResolvedEntry) => Plugin.PluginGraph<any, any, any, any>

export type UnknownPlugin = {
  readonly _tag: "UnknownPlugin"
  readonly id: string
  readonly name: string
}

export interface LoadedProfile {
  readonly launched: ProfileHost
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

/** An `inject` declaration the Cordis facade reads: a list of names, or a record of name to config. */
type InjectDeclaration = Parameters<typeof Cordis.Inject.resolve>[0]

const isInjectDeclaration = (value: unknown): value is InjectDeclaration =>
  Array.isArray(value) || recordOf(value) !== undefined

const injectNames = (inject: unknown): ReadonlyArray<string> => {
  if (Array.isArray(inject)) {
    return inject.filter(Predicate.isString)
  }
  const record = recordOf(inject)
  return record === undefined ? [] : Object.keys(record)
}

const fragmentsOf = (value: unknown): ReadonlyArray<readonly [string, MountSettings.InterceptFragment]> => {
  const record = recordOf(value)
  if (record === undefined) {
    return []
  }
  const fragments: Array<readonly [string, MountSettings.InterceptFragment]> = []
  for (const [name, fragment] of Object.entries(record)) {
    const fields = recordOf(fragment)
    if (fields !== undefined) {
      fragments.push([name, fields])
    }
  }
  return fragments
}

/** `true` is this entry's private room. A string is a shared room. Anything else leaves the service outside. */
const applyIsolate = (settings: MountSettings.MountSettings, entry: Entry): MountSettings.MountSettings => {
  let next = settings
  for (const [name, label] of Object.entries(recordOf(entry.isolate) ?? {})) {
    if (label === true) {
      next = MountSettings.isolate(next, name, Symbol.for(`etsc/profile/${entry.id}/${name}`))
    } else if (Predicate.isString(label) && label.length > 0) {
      next = MountSettings.isolate(next, name, label)
    }
  }
  return next
}

const applyFragments = (
  settings: MountSettings.MountSettings,
  fragments: ReadonlyArray<readonly [string, MountSettings.InterceptFragment]>
): MountSettings.MountSettings => {
  let next = settings
  for (const [name, fragment] of fragments) {
    next = MountSettings.intercept(next, name, fragment)
  }
  return next
}

const deriveSettings = (parent: MountSettings.MountSettings, entry: Entry): MountSettings.MountSettings =>
  applyFragments(
    applyFragments(applyIsolate(parent, entry), fragmentsOf(entry.intercept)),
    fragmentsOf(entry.inject)
  )

const gateInject = (
  graph: Plugin.PluginGraph<any, any, any, any>,
  names: ReadonlyArray<string>
): Plugin.PluginGraph<any, any, any, any> => {
  const node = graph.nodes[0]
  if (names.length === 0 || graph.nodes.length !== 1 || node === undefined) {
    return graph
  }
  const covered = new Set([
    ...node.requirements.map((tag) => tag.pluginKey),
    ...node.provides.map((tag) => tag.pluginKey)
  ])
  const extra = names.filter((name) => !covered.has(name)).map((name) => Plugin.service(name)<unknown>())
  return extra.length === 0 ? graph : Plugin.requires(graph, extra)
}

/** An instance that did not become active: the status it settled in, and the reason as a message. */
type Inactive = {
  readonly status: Instance.InstanceStatus
  readonly reason: string
  readonly expression?: ExpressionError
}

/**
 * How long a waiting plugin gets to start before it counts as held. The plugin a waiting one needs may be mounted in
 * the next slot, so it can start a moment after the waiting plugin first reports its wait.
 */
const HELD_GRACE = "100 millis"

/** Per-plugin startup deadline for initial mounts and reloads. */
export const PluginActivationTimeout = Context.Reference<Duration.Input>("@etsc/loader/PluginActivationTimeout", {
  defaultValue: () => "5 seconds"
})

/**
 * Wait for `instance` to settle. `None` means it became active, or is held: still `Pending` on a service it needs after
 * `HELD_GRACE`. A held instance starts by itself once the service appears, as on DSH, so it is not a failure. Otherwise
 * the result says why it did not: the cause it failed with, when it failed with one, and the status otherwise. The
 * full cause is logged as well.
 */
const activationReason = (instance: Instance.Instance) =>
  Effect.gen(function*() {
    const within = yield* PluginActivationTimeout
    const final = (status: Instance.InstanceStatus) =>
      status === "Active" || status === "Failed" || status === "Disposed"
    const first = yield* Stream.runHead(instance.states.pipe(
      Stream.filter(({ status, waitReason }) => final(status) || (status === "Pending" && Option.isSome(waitReason)))
    )).pipe(
      Effect.timeout(within),
      Effect.mapError((cause) =>
        Cause.isTimeoutError(cause)
          ? new App.LaunchTimeout({ name: instance.name, within: String(within) })
          : cause
      )
    )
    const settled = first._tag === "Some" && first.value.status === "Pending"
      ? yield* Stream.runHead(instance.states.pipe(Stream.filter(({ status }) => final(status)))).pipe(
        Effect.timeoutOption(HELD_GRACE),
        Effect.map((later) => Option.isNone(later) ? Option.none() : later.value)
      )
      : first
    // Still waiting on a service after the grace period: held, not failed.
    if (Option.isNone(settled) && first._tag === "Some") {
      return Option.none<Inactive>()
    }
    if (settled._tag === "Some" && settled.value.status === "Active") {
      return Option.none<Inactive>()
    }
    const status = settled._tag === "Some" ? settled.value.status : "Pending"
    if (settled._tag === "Some" && Option.isSome(settled.value.failure)) {
      const cause = settled.value.failure.value
      const failure = Cause.squash(cause)
      if (Predicate.isObject(failure) && failure.cause instanceof ExpressionError) {
        return Option.some<Inactive>({ status, reason: failure.cause.message, expression: failure.cause })
      }
      yield* Effect.logWarning(cause)
      return Option.some<Inactive>({ status, reason: messageOf(failure) })
    }
    return Option.some<Inactive>({ status, reason: `${instance.name} ended ${status}` })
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
  /** Resolution anchor available as `baseUrl` inside expressions and on Cordis contexts. */
  readonly baseUrl?: string | undefined
  /** What `ctx.get("profileContext")` returns in a `!!js` expression. Absent means the profile reports nothing. */
  readonly profileContext?: ProfileContext
  /** Base of `dshHomePath` in a `!!js` expression. Defaults to `$DSH_HOME`, then `~/.dsh`. */
  readonly dshHome?: string
}

const planSlots = Effect.fnUntraced(function*(
  options: ProfileOptions & {
    /**
     * A module that fails to import is recorded and left unmounted, instead of failing the plan. `loadProfile` does
     * not set this: the first load still fails. `reloadProfile` does, so the running plugin is stopped.
     */
    readonly recordModuleErrors?: boolean
  }
) {
  const composed = compose(options.base ?? [], options.layers)
  const scope = makeScope({
    profileContext: options.profileContext,
    dshHome: options.dshHome,
    baseUrl: options.baseUrl
  })
  const unknown: Array<UnknownPlugin> = []
  const failed: Array<ExpressionError> = []
  const unloaded: Array<ActivationFailure> = []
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
    parent: MountSettings.MountSettings,
    parentInject: ReadonlyArray<InjectDeclaration>,
    inherited: Inherited
  ) => Effect.Effect<void, ExpressionError | PluginModuleError, ModuleCache> = Effect.fnUntraced(
    function*(entry, parent, parentInject, inherited) {
      if (yield* isDisabled(scope, entry)) {
        return
      }
      const settings = deriveSettings(parent, entry)
      // Declarations from the outermost group to this entry, in the order DSH resolves them.
      const inject = isInjectDeclaration(entry.inject) ? [...parentInject, entry.inject] : [...parentInject]
      const nextInherited = [...inherited, specOf(entry)]
      if (entry.group === true) {
        if (Array.isArray(entry.config)) {
          for (const child of entry.config) {
            if (Predicate.isObject(child) && Predicate.isString(child.id) && Predicate.isString(child.name)) {
              yield* isolate(visit(child as Entry, settings, inject, nextInherited))
            }
          }
        }
        return
      }
      const listed = options.catalog?.get(entry.name)
      const name = entry.name
      const packageName = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/")
      const exactDir = options.packageDirs?.get(name)
      const subpath = exactDir === undefined && packageName !== name ? name : undefined
      const dir = exactDir ?? options.packageDirs?.get(packageName)
      let moduleFailed = false
      const loaded = dir === undefined || listed !== undefined ? undefined : yield* loadPlugin(dir, subpath).pipe(
        Effect.catch((error) => {
          if (options.recordModuleErrors !== true) return Effect.fail(error)
          moduleFailed = true
          unloaded.push({ id: entry.id, name: entry.name, message: error.message, restored: false })
          return Effect.succeed(undefined)
        })
      )
      if (moduleFailed) return
      const exported: PluginExport | undefined = listed !== undefined
        ? { _tag: "Factory", factory: listed }
        : loaded
      if (Predicate.isUndefined(exported)) {
        unknown.push({ _tag: "UnknownPlugin", id: entry.id, name: entry.name })
        return
      }
      const rawConfig = entry.config
      const dynamic = exported._tag === "Component" && hasJsExpr(rawConfig)
      const config = dynamic || rawConfig === undefined
        ? rawConfig
        : yield* resolveExpression(entry.id, "config", () => interpolate(scope, rawConfig))
      const mount: Mount = exported._tag === "Factory"
        ? {
          _tag: "Graph",
          graph: gateInject(
            exported.factory({ id: entry.id, name: entry.name, ...(Predicate.isUndefined(config) ? {} : { config }) }),
            inject.flatMap(injectNames)
          )
        }
        : {
          _tag: "Component",
          component: exported.component,
          config,
          inject,
          expressionScope: dynamic ? scope : undefined
        }
      mounted.push({
        id: entry.id,
        name: entry.name,
        dir,
        fingerprint: JSON.stringify({
          name: entry.name,
          config: config ?? null,
          ...(dynamic ? { home: scope.dshHomePath() } : {}),
          inject: entry.inject ?? null,
          inherited: nextInherited
        }),
        context: settings,
        mount
      })
    }
  )
  const rootSettings = MountSettings.make()
  for (const entry of composed.entries) {
    yield* isolate(visit(entry, rootSettings, [], []))
  }
  return { composed, mounted, unknown, failed, unloaded }
})

export const loadProfile = Effect.fnUntraced(function*<E = never>(
  options: ProfileOptions & {
    /** Services owned by the profile root and available before any entry mounts. */
    readonly hostServices?: HostServices
    /** Mount scoped host services before any profile entry starts. */
    readonly prepareHost?: PrepareHost<E>
  }
) {
  const moduleCache = yield* makeModuleCache
  const planned = yield* planSlots(options).pipe(Effect.provideService(ModuleCache, moduleCache))
  const launched = yield* mountAll(
    planned.mounted,
    options.name ?? "profile",
    planned.failed,
    options,
    options.baseUrl
  )
  const failed = new Set(planned.failed.map(({ id }) => id))
  const mounted = planned.mounted.filter(({ id }) => !failed.has(id))
  return profileFrom(planned, mounted, launched, moduleCache, [])
})

/** `mounted` is what is running, which differs from `planned.mounted` where a reload rolled a replacement back. */
const profileFrom = (
  planned: {
    readonly composed: ReturnType<typeof compose>
    readonly unknown: ReadonlyArray<UnknownPlugin>
    readonly failed: ReadonlyArray<ExpressionError>
  },
  mounted: ReadonlyArray<MountSlot>,
  launched: ProfileHost,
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
 * Mount `slot` under the profile root and wait until its plugins are active or held on a service. `Some` carries the
 * reason the first inactive plugin gave; `None` means every plugin is active or held. Mounting itself can still fail
 * with an error.
 */
const mountSlot = (launched: ProfileHost, slot: MountSlot) =>
  Effect.gen(function*() {
    yield* mountInto(launched, slot)
    const mounted = (yield* profileContainers(launched)).find((child) => child.name === slot.id)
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

const disposeSlot = (launched: ProfileHost, id: string) =>
  Effect.gen(function*() {
    const child = (yield* profileContainers(launched)).find((item) => item.name === id)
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
  options: Omit<ProfileOptions, "baseUrl">,
  changed: ReadonlyArray<string> = []
) {
  const dependents = yield* current.moduleCache.dependents(changed)
  const changedPackage = (dir: string | undefined) =>
    dir !== undefined && (
      changed.some((file) => within(file, dir)) || dependents.some((file) => within(file, dir))
    )
  const changedDirs = [...(options.packageDirs?.values() ?? [])].filter(changedPackage)
  // `dependents` are loaded modules that import a changed file, including one outside their package.
  yield* current.moduleCache.invalidate([...changed, ...changedDirs, ...dependents])
  // A module that fails to import is recorded in `unloaded` and left out of `mounted`, so the old instance is disposed
  // below and not started again. DSH stops that plugin and does not keep the previous code running.
  const launched = current.launched
  const planned = yield* planSlots({
    ...options,
    baseUrl: launched.cordis.baseUrl,
    recordModuleErrors: true
  }).pipe(
    Effect.provideService(ModuleCache, current.moduleCache)
  )
  const children = yield* profileContainers(launched)
  const stale = children.filter((child) => {
    const slot = planned.mounted.find((item) => item.id === child.name)
    return slot === undefined || slot.fingerprint !== current.fingerprints.get(child.name) || changedPackage(slot.dir)
  })
  for (const child of stale) {
    yield* Instance.dispose(child).pipe(Effect.provideService(Registry.Registry, launched.registry))
  }
  const live = new Set((yield* profileContainers(launched)).map((child) => child.name))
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
  rolledBack.push(...planned.unloaded)
  return profileFrom(planned, running, launched, current.moduleCache, rolledBack)
})

type WatchProfileOptions = Omit<ProfileOptions, "layers"> & {
  readonly layers?: ProfileOptions["layers"]
  readonly dir: string
  readonly installAnchor?: string
  readonly resolveBundle?: (packageName: string) => string | undefined
  /** Select the native `profile.toml` reader. Omit for DSH profiles. */
  readonly format?: "toml" | "dsh"
}

export const watchProfile = (options: WatchProfileOptions) => watchBody(options).pipe(Effect.provide(layer))

const samePaths = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((path, index) => path === right[index])

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|json)$/
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"])

/**
 * How long, after the watchers are ready, to compare loaded files with disk.
 * macOS FSEvents can drop a write that lands just after `onReady`. The comparison reloads a dropped write from its new
 * contents, then stops. It does not delay `watchProfile`.
 */
const BLIND_WINDOW_MS = 1000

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

const watchBody = Effect.fnUntraced(function*(options: WatchProfileOptions) {
  const fs = yield* FileSystem.FileSystem
  const readProfile = options.format === "toml" ? readTomlProfile : readProfileLayers
  const readLayers = readProfile({
    dir: options.dir,
    ...(options.installAnchor === undefined ? {} : { installAnchor: options.installAnchor }),
    ...(options.resolveBundle === undefined ? {} : { resolveBundle: options.resolveBundle })
  })
  const hash = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("hex")
  // A plugin may rewrite its configuration while mounting. Record the bytes the parser consumed.
  const read = Effect.gen(function*() {
    const hashes = new Map<string, string>()
    const recording = FileSystem.make({
      ...fs,
      readFile: (file) =>
        fs.readFile(file).pipe(Effect.map((bytes) => {
          hashes.set(file, hash(bytes))
          return bytes
        }))
    })
    const profile = yield* Unify.unify(readLayers).pipe(Effect.provideService(FileSystem.FileSystem, recording))
    return { ...profile, hashes }
  })
  const first = yield* read
  const current = yield* Ref.make(
    yield* loadProfile({ ...options, base: first.base, layers: first.layers })
  )
  const pluginDirs = [...new Set(options.packageDirs?.values() ?? [])]
  const outsidePackage = (files: ReadonlyArray<string>) =>
    files.filter((file) => !pluginDirs.some((dir) => within(file, dir)))
  const initial = yield* Ref.get(current)
  type WatchSet = { readonly profile: ReadonlyArray<string>; readonly imported: ReadonlyArray<string> }
  // Profile files, plus files a plugin imports that live outside its package. Those are watched as files, so an
  // unimported file under node_modules still does not trigger a reload.
  const watchSet = yield* SubscriptionRef.make<WatchSet>({
    profile: first.watched,
    imported: outsidePackage(yield* initial.moduleCache.importedFiles)
  })
  // Files that changed since the last reload. Events inside one debounce window are batched, so none is lost.
  const pending = yield* Ref.make<ReadonlyArray<string>>([])
  const ticks = yield* Queue.unbounded<void>()
  // Contents last loaded for each watched file. A later comparison reloads a file whose contents moved without an event.
  const seen = yield* Ref.make(new Map<string, string>())
  const scope = yield* Scope.Scope
  const trackedFiles = Effect.gen(function*() {
    const set = yield* SubscriptionRef.get(watchSet)
    const loaded = yield* Ref.get(current)
    return [...new Set([...set.profile, ...(yield* loaded.moduleCache.importedFiles)])]
  })
  const digest = (file: string) =>
    fs.readFile(file).pipe(
      Effect.map(hash),
      Effect.orElseSucceed(() => "")
    )
  const recordLoaded = Effect.fnUntraced(function*(profile: typeof first, changed?: ReadonlyMap<string, string>) {
    const next = new Map(yield* Ref.get(seen))
    for (const [file, hash] of changed ?? []) next.set(file, hash)
    for (const file of profile.watched) next.set(file, profile.hashes.get(file) ?? "")
    // Native imports bypass the profile reader. Only newly discovered modules need a baseline here.
    for (const file of yield* trackedFiles) {
      if (!next.has(file)) next.set(file, yield* digest(file))
    }
    yield* Ref.set(seen, next)
  })
  const isNewer = (file: string) =>
    digest(file).pipe(Effect.flatMap((hash) => Ref.get(seen).pipe(Effect.map((map) => map.get(file) !== hash))))
  const scanFiber = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(undefined)
  const blindScan = Effect.gen(function*() {
    const until = Date.now() + BLIND_WINDOW_MS
    while (Date.now() < until) {
      let found = false
      for (const file of yield* trackedFiles) {
        if (!(yield* isNewer(file))) continue
        yield* Ref.update(pending, (files) => files.includes(file) ? files : [...files, file])
        found = true
      }
      if (found) yield* Queue.offer(ticks, undefined)
      yield* Effect.sleep("40 millis")
    }
  })
  const rescan = () =>
    Effect.gen(function*() {
      const previous = yield* Ref.get(scanFiber)
      if (previous !== undefined) yield* Fiber.interrupt(previous)
      yield* Ref.set(scanFiber, yield* Effect.forkIn(blindScan, scope))
    })
  yield* recordLoaded(first)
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
  const watcherCount = (set: WatchSet) => set.profile.length + set.imported.length + pluginDirs.length
  const attach = Effect.fnUntraced(function*(set: WatchSet) {
    const gate = yield* arm(watcherCount(set))
    yield* SubscriptionRef.set(watchSet, set)
    yield* Deferred.await(gate)
  })
  const ready = yield* arm(watcherCount(yield* SubscriptionRef.get(watchSet)))
  yield* Effect.forkScoped(
    SubscriptionRef.changes(watchSet).pipe(
      Stream.switchMap((set) => {
        const generation = latch
        if (generation === undefined) return Stream.empty
        return Stream.mergeAll([
          ...set.profile.map((file) => watchFile(fs, file, generation, signal)),
          ...set.imported.map((file) => watchFile(fs, file, generation, signal)),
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
          const queued = yield* Ref.getAndSet(pending, [])
          // A watcher event for contents already loaded, or a second notice of the same write, is not a reload.
          const known = yield* Ref.get(seen)
          const changed = new Map<string, string>()
          for (const file of queued) {
            const hash = yield* digest(file)
            if (known.get(file) !== hash) changed.set(file, hash)
          }
          if (changed.size === 0) {
            if ((yield* Ref.get(pending)).length > 0) yield* Queue.offer(ticks, undefined)
            return
          }
          let next = yield* read
          let attached = yield* SubscriptionRef.get(watchSet)
          // A write during the switch can change the bundle list again. Attach the paths of the final read.
          while (!samePaths(attached.profile, next.watched)) {
            attached = { profile: next.watched, imported: attached.imported }
            yield* attach(attached)
            next = yield* read
          }
          const previous = yield* Ref.get(current)
          const reloaded = yield* reloadProfile(previous, {
            ...options,
            base: next.base,
            layers: next.layers
          }, [...changed.keys()]).pipe(
            Effect.catch((cause) => Effect.logError(cause).pipe(Effect.as(previous)))
          )
          const imported = outsidePackage(yield* reloaded.moduleCache.importedFiles)
          if (!samePaths(attached.imported, imported)) {
            yield* attach({ profile: attached.profile, imported })
          }
          yield* Ref.set(current, reloaded)
          for (const failure of reloaded.rolledBack) {
            yield* Effect.logWarning(
              `plugin ${failure.name} (${failure.id}) failed to reload; ${
                failure.restored ? "the previous version is running again" : "it is not running"
              }: ${failure.message}`
            )
          }
          yield* recordLoaded(next, changed)
          yield* rescan()
          if ((yield* Ref.get(pending)).length > 0) yield* Queue.offer(ticks, undefined)
        }).pipe(Effect.catch((cause) => Effect.logError(cause)))
      )
    )
  )
  // Return only once the first watchers are installed, so a write cannot land before anything is listening.
  yield* Deferred.await(ready)
  yield* rescan()
  return current
})

/**
 * How a slot is mounted. `Graph` is an Effect plugin graph. `Component` is a DSH `apply(ctx, config)`, which the Cordis
 * facade mounts under the profile root with the slot's isolate map.
 */
export type Mount =
  | { readonly _tag: "Graph"; readonly graph: Plugin.PluginGraph<any, any, any, any> }
  | {
    readonly _tag: "Component"
    readonly component: Cordis.CordisComponent
    readonly config: unknown
    readonly expressionScope: ExpressionScope | undefined
    /** The `inject` declarations of the entry and its groups, outermost first. Resolved on mount, as DSH does. */
    readonly inject: ReadonlyArray<InjectDeclaration>
  }

export type MountSlot = {
  readonly id: string
  readonly name: string
  readonly fingerprint: string
  readonly mount: Mount
  readonly context: MountSettings.MountSettings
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

/** Where slots mount: a root instance with the registry and events that serve it. */
interface ProfileHost extends App.Launched {
  readonly cordis: Cordis.Context
  readonly entryRows: WeakMap<Instance.Instance, () => LiveProfileEntry | undefined>
}

interface LiveProfileEntry extends Cordis.CordisEntry {
  readonly disabled: false
  readonly fiber: Pick<Cordis.CordisFiber, "state">
  readonly parent: {
    readonly tree: {
      readonly ctx: { readonly baseUrl: string | undefined; readonly fiber: Cordis.CordisFiber }
      readonly store: Readonly<Record<string, never>>
      readonly commit: () => void
    }
  }
}

type LiveEntries = () => ReadonlyArray<LiveProfileEntry>

type HostServices =
  | Readonly<Record<string, unknown>>
  | ((entries: LiveEntries) => Readonly<Record<string, unknown>>)

type PrepareHost<E> = (context: Cordis.Context, entries: LiveEntries) => Effect.Effect<void, E>

const entryRow = (host: ProfileHost, slot: MountSlot, fiber: LiveProfileEntry["fiber"]): LiveProfileEntry => ({
  id: slot.id,
  options: { id: slot.id, name: slot.name },
  disabled: false,
  fiber,
  parent: {
    tree: {
      ctx: {
        baseUrl: slot.dir === undefined ? host.cordis.baseUrl : pathToFileURL(join(slot.dir, "package.json")).href,
        fiber: host.cordis.fiber
      },
      // ETSC owns the profile's rows. The DSH Loader persists changes only for its own trees.
      store: {},
      commit: () => {}
    }
  }
})

const listLiveEntries = (host: ProfileHost): ReadonlyArray<LiveProfileEntry> =>
  Effect.runSync(host.root.children).flatMap((container) => {
    const row = host.entryRows.get(container)?.()
    return row === undefined ? [] : [row]
  })

const profileContainers = (host: ProfileHost) =>
  Effect.map(host.root.children, (children) => children.filter((child) => host.entryRows.has(child)))

/**
 * Mount one slot under `host.root`. A graph mounts through `Instance.use`. A DSH component mounts through the Cordis
 * facade over the same root, using the slot's isolate map, so `ctx.effect` disposers run when the slot is disposed.
 */
const mountInto = (host: ProfileHost, slot: MountSlot) => {
  const mount = slot.mount
  if (mount._tag === "Graph") {
    // A dynamically imported factory erases its requirements. Its plugin must run
    // in the profile host, and mountSlot reports missing services at runtime.
    const graph = mount.graph as Plugin.PluginGraph<unknown, unknown, never>
    return Instance.use(graph, {
      name: slot.id,
      parent: host.root,
      settings: slot.context,
      events: host.events
    }).pipe(
      Effect.provideService(Registry.Registry, host.registry),
      Effect.tap((container) =>
        Effect.sync(() => {
          if (slot.dir === undefined) {
            host.entryRows.set(container, () => undefined)
            return
          }
          // Keep packaged native graphs in the SDK package inventory when they have an active node.
          const row = entryRow(host, slot, { state: Cordis.FiberState.ACTIVE })
          host.entryRows.set(container, () => {
            const children = Effect.runSync(container.children)
            return children.some((child) => Effect.runSync(child.status) === "Active") ? row : undefined
          })
        })
      )
    )
  }
  // Same shape as a graph mount: a container named after the slot, with the component as its one plugin node.
  // `mountSlot` reads the plugin nodes under the container to see whether the component activated.
  return Effect.gen(function*() {
    const container = yield* Instance.make({ name: slot.id, parent: host.root })
    yield* Effect.sync(() => {
      host.entryRows.set(container, () => undefined)
      const ctx = Cordis.Context.assemble({
        fiber: container,
        registry: host.registry,
        events: host.events,
        logger: host.logger,
        mountSettings: slot.context,
        runtimeScope: container.scope,
        parentContext: host.cordis
      })
      const inject = mount.inject.reduce<Record<string, unknown>>(
        (resolved, declaration) => Cordis.Inject.resolve(declaration, resolved),
        {}
      )
      const scope = mount.expressionScope
      ctx.plugin(mount.component, mount.config, slot.name, {
        inject,
        entry: (fiber) => {
          const row = entryRow(host, slot, fiber)
          host.entryRows.set(container, () => fiber.state === Cordis.FiberState.DISPOSED ? undefined : row)
          return row
        },
        ...(scope === undefined ? {} : {
          transformConfig: (ctx: Cordis.Context, value: unknown) => {
            try {
              return interpolate({ ...scope, baseUrl: ctx.baseUrl, ctx }, value)
            } catch (cause) {
              throw new ExpressionError({ id: slot.id, field: "config", message: messageOf(cause) })
            }
          }
        })
      })
    })
  })
}

const mountAll = <E>(
  mounted: ReadonlyArray<MountSlot>,
  name: string,
  expressionFailures: Array<ExpressionError>,
  { hostServices, prepareHost, profileContext }: {
    readonly hostServices?: HostServices
    readonly prepareHost?: PrepareHost<E>
    readonly profileContext?: ProfileContext
  },
  baseUrl: string | undefined
) =>
  Effect.gen(function*() {
    const registry = yield* Registry.Registry
    const events = yield* Events.make()
    const logger = yield* Logger.make()
    const root = yield* Effect.acquireRelease(
      Instance.make({ name }),
      (root) => Instance.dispose(root).pipe(Effect.provideService(Registry.Registry, registry))
    )
    const launch = { root, registry, events, logger, mountSettings: MountSettings.make() } satisfies App.Launched
    const cordis = yield* Cordis.Context.from(launch).pipe(Scope.provide(root.scope))
    cordis.baseUrl = baseUrl
    const host: ProfileHost = { ...launch, cordis, entryRows: new WeakMap() }
    const entries = () => listLiveEntries(host)
    const services = typeof hostServices === "function" ? hostServices(entries) : hostServices
    for (
      const [key, value] of Object.entries({
        ...(profileContext === undefined ? {} : { profileContext }),
        ...services
      })
    ) {
      cordis.provide(key, value)
    }
    if (prepareHost !== undefined) yield* prepareHost(cordis, entries)
    for (const item of mounted) {
      yield* mountInto(host, item)
    }
    const children = yield* profileContainers(host)
    for (const child of children) {
      const plugins = yield* child.children
      for (const plugin of plugins) {
        const inactive = yield* activationReason(plugin)
        if (Option.isNone(inactive)) continue
        const { status, expression } = inactive.value
        if (expression === undefined) return yield* new App.ChildFailed({ name: plugin.name, status })
        expressionFailures.push(expression)
        yield* disposeSlot(host, child.name)
        break
      }
    }
    return host
  }).pipe(Effect.provide(Registry.layer))
