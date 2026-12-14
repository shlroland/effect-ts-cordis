import * as Core from "@etsc/core/engine/Plugin"
import type { Effect } from "effect"

export {
  CircularDependency,
  dependencies,
  DuplicateProvide,
  InvalidRequirement,
  isPluginService,
  makeGraph,
  merge,
  mergeAll,
  type PluginGraph,
  type PluginId,
  type PluginNode,
  type PluginService,
  provide,
  requires,
  service
} from "@etsc/core/engine/Plugin"

type Setup = () => Generator<Effect.Effect<any, any, any>, any, never>
type Tags = ReadonlyArray<Core.PluginService<any, any>>

const missingTransform = () =>
  new Core.InvalidRequirement({
    description: "Use @etsc/bun-plugin as a Bun preload or build plugin for direct Plugin.effect / Plugin.gen calls."
  })

// Only transformed calls receive the extra argument. Never let an untransformed
// call construct a graph whose type promises waits absent from the runtime.
export function effect<Key extends string, Shape, Eff extends Effect.Effect<any, any, any>, A extends Shape>(
  tag: Core.PluginService<Key, Shape>,
  setup: () => Generator<Eff, A, never>
): Core.PluginGraph<Core.PluginId<Key>, Effect.Error<Eff>, Effect.Services<Eff>, never>
export function effect(tag: Core.PluginService<any, any>, tags: Setup | Tags, setup?: Setup) {
  if (typeof tags === "function" || !setup) throw missingTransform()
  return Core.effect(tag, tags, setup)
}

export function gen<Eff extends Effect.Effect<any, any, any>, A>(
  setup: () => Generator<Eff, A, never>
): Core.PluginGraph<never, Effect.Error<Eff>, Effect.Services<Eff>, never>
export function gen(tags: Setup | Tags, setup?: Setup) {
  if (typeof tags === "function" || !setup) throw missingTransform()
  return Core.gen(tags, setup)
}
