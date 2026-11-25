import { Effect } from "effect"
import type * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Events from "../../../engine/Events.ts"
import * as Instance from "../../../engine/Instance.ts"
import type * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { ChildFailed } from "../../../runtime/App.ts"
import { attachCordisLifecycle } from "../lifecycleEvents.ts"
import {
  componentToGraph,
  type CordisComponent,
  isCordisComponent,
  isPluginGraph,
  resolvePluginMountName
} from "../pluginEntry.ts"
import type { Context } from "./types.ts"

export type PluginApiOptions = {
  readonly fiber: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly engineContext: EngineContext.EngineContext
  readonly getCtx: () => Context
}

/** Cordis `ctx.plugin` — native graph or Cordis component → Instance.use. */
export const createPluginApi = (options: PluginApiOptions): Context["plugin"] => {
  const { fiber, registry, events, engineContext, getCtx } = options

  const mountGraph = (
    graph: Plugin.PluginGraph<any, any, any>,
    name?: string
  ): Promise<Instance.Instance> =>
    Effect.runPromise(
      Effect.gen(function*() {
        const mount = yield* Instance.use(graph, {
          name,
          parent: fiber,
          context: engineContext,
          events
        })
        yield* Effect.forkChild(attachCordisLifecycle(mount, events))
        const children = yield* mount.children
        for (const child of children) {
          yield* Effect.forkChild(attachCordisLifecycle(child, events))
          while ((yield* child.status) !== "Active") {
            if ((yield* child.status) === "Failed") {
              return yield* Effect.fail(
                new ChildFailed({ name: child.name, status: yield* child.status })
              )
            }
            yield* Effect.sleep("5 millis")
          }
        }
        return mount
      }).pipe(
        Effect.provideService(Registry.Registry, registry)
      )
    )

  return ((
    entry: Plugin.PluginGraph<any, any, any> | CordisComponent,
    second?: unknown,
    third?: string
  ) => {
    if (isPluginGraph(entry)) {
      const name = typeof second === "string" ? second : undefined
      return mountGraph(entry, name)
    }
    if (!isCordisComponent(entry)) {
      return Promise.reject(
        new Error("ctx.plugin expects a PluginGraph, class, function, or { apply }")
      )
    }
    const config = second
    const name = resolvePluginMountName(entry, third)
    return mountGraph(componentToGraph(entry, getCtx(), config), name)
  }) as Context["plugin"]
}
