import { App, Plugin } from "@etsc/core"
import { Effect, Predicate, Schema } from "effect"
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
import { applyPatches, type Entry, type Patch, type PatchWarning } from "./Patch.ts"

class ProfileGraphError extends Schema.TaggedError<ProfileGraphError>()("ProfileGraphError", {
  message: Schema.String
}) {}

type MergeError = Plugin.DuplicateProvide | Plugin.CircularDependency | ProfileGraphError

const mergeError = (cause: unknown): MergeError => {
  if (cause instanceof Plugin.DuplicateProvide || cause instanceof Plugin.CircularDependency) {
    return cause
  }
  return new ProfileGraphError({
    message: messageOf(cause)
  })
}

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
}

const compose = (layers: ReadonlyArray<ReadonlyArray<Patch>>) => {
  let entries: ReadonlyArray<Entry> = []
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

const mergeGraphs = (graphs: ReadonlyArray<Plugin.PluginGraph<any, any, any>>) => {
  if (graphs.length === 0) {
    return Plugin.mergeAll()
  }
  return Plugin.mergeAll(...graphs)
}

export const loadProfile = Effect.fnUntraced(function*(options: {
  readonly layers: ReadonlyArray<ReadonlyArray<Patch>>
  readonly catalog: ReadonlyMap<string, PluginFactory>
  readonly name?: string
  /** What `ctx.get("profileContext")` returns in a `!!js` expression. Absent means the profile reports nothing. */
  readonly profileContext?: ProfileContext
  /** Base of `dshHomePath` in a `!!js` expression. Defaults to `$DSH_HOME`, then `~/.dsh`. */
  readonly dshHome?: string
}) {
  const composed = compose(options.layers)
  const scope = makeScope({ profileContext: options.profileContext, dshHome: options.dshHome })
  const unknown: Array<UnknownPlugin> = []
  const graphs: Array<Plugin.PluginGraph<any, any, any>> = []
  const mountEntry: (entry: Entry) => Effect.Effect<void, ExpressionError> = Effect.fnUntraced(function*(entry: Entry) {
    if (yield* isDisabled(scope, entry)) {
      return
    }
    if (entry.group === true) {
      if (Array.isArray(entry.config)) {
        for (const child of entry.config) {
          if (Predicate.isObject(child) && Predicate.isString(child.id) && Predicate.isString(child.name)) {
            yield* mountEntry(child as Entry)
          }
        }
      }
      return
    }
    const factory = options.catalog.get(entry.name)
    if (Predicate.isUndefined(factory)) {
      unknown.push({ _tag: "UnknownPlugin", id: entry.id, name: entry.name })
      return
    }
    const rawConfig = entry.config
    const config = Predicate.isUndefined(rawConfig)
      ? undefined
      : yield* resolveExpression(entry.id, "config", () => interpolate(scope, rawConfig))
    graphs.push(
      factory({ id: entry.id, name: entry.name, ...(Predicate.isUndefined(config) ? {} : { config }) })
    )
  })
  for (const entry of composed.entries) {
    yield* mountEntry(entry)
  }
  const graph = yield* Effect.try({
    try: () => mergeGraphs(graphs),
    catch: mergeError
  })
  const launched = yield* App.launch(graph, { name: options.name ?? "profile" })
  return {
    launched,
    entries: composed.entries,
    warnings: composed.warnings,
    unknown
  } satisfies LoadedProfile
})
