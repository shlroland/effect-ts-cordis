import { Effect, Stream } from "effect"

export const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect)

import type { Context } from "../../packages/core/src/bridge/Context.ts"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import type * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"

export const mountNative = <P, E, R, U>(ctx: Context, graph: Plugin.PluginGraph<P, E, R, U>, name: string) =>
  Effect.gen(function*() {
    const root = yield* Instance.use(graph, {
      name,
      parent: ctx.fiber,
      events: ctx.events,
      settings: ctx.mountSettings
    }).pipe(Effect.provideService(Registry.Registry, ctx.serviceRegistry))
    for (const child of yield* root.children) {
      yield* Stream.runHead(
        child.states.pipe(Stream.filter(({ status }) => status === "Active" || status === "Failed"))
      )
    }
    return root
  })
