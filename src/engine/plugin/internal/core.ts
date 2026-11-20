import { Context, Effect } from "effect"
import {
  describe,
  InvalidPluginProbeYield,
  isGenerator,
  isPluginService,
  makeGraph,
  type PluginGraph,
  type PluginNode,
  type PluginService,
  PluginServiceBrand,
  stubFor
} from "./kit"

/** Brand a Context.Service so Plugin.gen can recognize `yield* Database`. */
export const service = <Shape>(key: string): PluginService<Shape> => {
  const tag = Context.Service<Shape>(key)
  return Object.assign(tag, {
    [PluginServiceBrand]: true as const,
    pluginKey: key
  })
}

export const gen = <Eff extends Effect.Effect<any, any, any>, AEff>(
  fn: () => Generator<Eff, AEff, never>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const seen = new Set<PluginService<any>>()
  const requirements: Array<PluginService<any>> = []

  const it = fn()
  let step = it.next()

  while (!step.done) {
    const yielded = step.value
    if (isPluginService(yielded)) {
      if (!seen.has(yielded)) {
        seen.add(yielded)
        requirements.push(yielded)
      }
      step = it.next(stubFor() as never)
      continue
    }
    // Ordinary Effects / nested Generators are for the real run — do not dry-run them.
    // `yield* innerGen()` is flattened; this branch is for `yield gen()`.
    if (Effect.isEffect(yielded) || isGenerator(yielded)) {
      step = it.next(stubFor() as never)
      continue
    }
    throw new InvalidPluginProbeYield({
      description: `Plugin.gen probe: yielded a value that is not a Plugin.service, Effect, or Generator. `
        + `yield* Plugin.service(...) is collected; Effects and Generators are skipped. `
        + `Got: ${describe(yielded)}`
    })
  }

  const pluginNode: PluginNode<AEff, Effect.Error<Eff>, Effect.Services<Eff>> = {
    requirements,
    provides: [],
    effect: Effect.gen(fn) as Effect.Effect<AEff, Effect.Error<Eff>, Effect.Services<Eff>>
  }

  return makeGraph([pluginNode])
}

/**
 * Layer-like node: probe `requirements` from `fn`, declare `provides: [tag]`.
 * Success value of `fn` should be the implementation for `tag` (`AEff extends Shape`).
 * Yielding `tag` itself is dropped from requirements to avoid a self-wait cycle.
 */
export const effect = <Shape, Eff extends Effect.Effect<any, any, any>, AEff extends Shape>(
  tag: PluginService<Shape>,
  fn: () => Generator<Eff, AEff, never>
): PluginGraph<AEff, Effect.Error<Eff>, Effect.Services<Eff>> => {
  const graph = gen(fn)
  const node = graph.nodes[0]!
  return makeGraph([{
    requirements: node.requirements.filter((s) => s !== tag),
    provides: [tag],
    effect: node.effect
  }])
}

/** Author-facing API object (Layer-like). */
export const Plugin = {
  service,
  gen,
  effect
} as const
