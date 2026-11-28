import { App, Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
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
    message: cause instanceof Error ? cause.message : String(cause)
  })
}

export type PluginFactory = (entry: Entry) => Plugin.PluginGraph<any, any, any>

export type UnknownPlugin = {
  readonly _tag: "UnknownPlugin"
  readonly id: string
  readonly name: string
}

export interface LoadedProfile {
  readonly launched: App.Launched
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
}) {
  const composed = compose(options.layers)
  const unknown: Array<UnknownPlugin> = []
  const graphs: Array<Plugin.PluginGraph<any, any, any>> = []
  for (const entry of composed.entries) {
    if (entry.disabled === true) {
      continue
    }
    const factory = options.catalog.get(entry.name)
    if (factory === undefined) {
      unknown.push({ _tag: "UnknownPlugin", id: entry.id, name: entry.name })
      continue
    }
    graphs.push(factory(entry))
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
