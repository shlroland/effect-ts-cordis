import { Effect, Option } from "effect"
import type * as EngineContext from "../../../engine/EngineContext.ts"
import type * as Events from "../../../engine/Events.ts"
import * as Instance from "../../../engine/Instance.ts"
import type * as Plugin from "../../../engine/Plugin.ts"
import * as Registry from "../../../engine/Registry.ts"
import { ChildFailed } from "../../../runtime/App.ts"
import { setFiberInject } from "../fiberInject.ts"
import { attachCordisLifecycle } from "../lifecycleEvents.ts"
import {
  componentInjectMap,
  componentToGraph,
  type CordisComponent,
  type CordisInject,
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

/**
 * Cordis `fiber.await`: settle when Active/Failed, or Pending with a waitReason
 * (inject deps missing). Do not hang forever on unmet inject.
 */
const waitSettled = (node: Instance.Instance): Effect.Effect<void, ChildFailed> =>
  Effect.gen(function*() {
    for (;;) {
      const status = yield* node.status
      if (status === "Active" || status === "Failed" || status === "Disposed") {
        if (status === "Failed") {
          return yield* Effect.fail(
            new ChildFailed({ name: node.name, status })
          )
        }
        return
      }
      if (status === "Pending") {
        const reason = yield* node.waitReason
        if (Option.isSome(reason)) {
          return
        }
      }
      yield* Effect.sleep("5 millis")
    }
  })

/** Cordis `ctx.plugin` — native graph or Cordis component → Instance.use. */
export const createPluginApi = (options: PluginApiOptions): Context["plugin"] => {
  const { fiber, registry, events, engineContext, getCtx } = options

  const mountGraph = (
    graph: Plugin.PluginGraph<any, any, any>,
    name: string | undefined,
    inject: CordisInject | undefined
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
          setFiberInject(child, inject, fiber)
          yield* Effect.forkChild(attachCordisLifecycle(child, events))
          yield* waitSettled(child)
        }
        return mount
      }).pipe(
        Effect.provideService(Registry.Registry, registry)
      )
    )

  const plugin = ((
    entry: Plugin.PluginGraph<any, any, any> | CordisComponent,
    second?: unknown,
    third?: string
  ) => {
    if (isPluginGraph(entry)) {
      const name = typeof second === "string" ? second : undefined
      return mountGraph(entry, name, undefined)
    }
    if (!isCordisComponent(entry)) {
      return Promise.reject(
        new Error("ctx.plugin expects a PluginGraph, class, function, or { apply }")
      )
    }
    const config = second
    const name = resolvePluginMountName(entry, third)
    return mountGraph(
      componentToGraph(entry, getCtx(), config),
      name,
      componentInjectMap(entry)
    )
  }) as Context["plugin"]

  return plugin
}

/** Cordis `ctx.inject(deps, callback)` → `use({ inject, apply })`. */
export const createInjectApi = (
  plugin: Context["plugin"]
): Context["inject"] =>
(inject, callback) =>
  plugin({
    inject,
    apply: callback,
    name: callback.name || "inject"
  })
