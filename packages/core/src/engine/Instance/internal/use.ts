import { Effect, Scope } from "effect"
import * as Events from "../../Events.ts"
import * as MountSettings from "../../MountSettings.ts"
import type { PluginGraph, PluginNode } from "../../Plugin/internal/graph.ts"
import type { PluginId } from "../../Plugin/internal/service.ts"
import * as Registry from "../../Registry/internal/core.ts"
import type * as ServiceConfig from "../../ServiceConfig.ts"
import { type CreateInstanceOptions, dispose, type Instance, isDisposeRequested, make } from "./lifecycle.ts"
import { supervise } from "./supervise.ts"

export interface UseOptions {
  readonly name?: string | undefined
  /** Realm selections and service configuration for this graph. Defaults to empty settings. */
  readonly settings?: MountSettings.MountSettings | undefined
  readonly events?: Events.Events | undefined
  /** Controls disposal of this mount. Pass settings explicitly to share them. */
  readonly parent?: Instance | undefined
}

const nodeName = (node: PluginNode<any, any, any>, index: number): string => {
  if (node.provides.length > 0) {
    return node.provides.map((tag) => tag.pluginKey).join("+")
  }
  return `anonymous#${index}`
}

export const mountNode = Effect.fnUntraced(function*<A>(
  node: PluginNode<any, any, any>,
  options: CreateInstanceOptions & {
    readonly parent: Instance
    readonly settings: MountSettings.MountSettings
    readonly events: Events.Events
  },
  attach: (instance: Instance) => Effect.Effect<A>
): Effect.fn.Return<A, never, Registry.Registry> {
  const registry = yield* Registry.Registry
  const child = yield* make(options)
  const result = yield* Effect.suspend(() => attach(child)).pipe(Effect.onError(() => dispose(child)))
  const changes = registry.watch === undefined ?
    registry.changes :
    yield* registry.watch((select) =>
      node.requirements.some(({ pluginKey }) =>
        select(child, pluginKey, MountSettings.realmFor(options.settings, pluginKey))
      )
    ).pipe(Effect.provideService(Scope.Scope, child.scope))
  yield* Effect.forkIn(supervise(registry, child, node, options.settings, options.events, changes), child.scope)
  return result
})

export const mountGraph = Effect.fnUntraced(function*(
  root: Instance,
  graph: PluginGraph<any, any, any, any>,
  settings: MountSettings.MountSettings,
  events: Events.Events
) {
  const children: Array<Instance> = []
  for (let index = 0; index < graph.nodes.length; index++) {
    const node = graph.nodes[index]!
    const child = yield* mountNode(node, {
      name: nodeName(node, index),
      parent: root,
      settings,
      events
    }, Effect.succeed)
    children.push(child)
  }
  return children
}, (mount, root) => Effect.onError(mount, () => dispose(root)))

type RuntimeServices = Scope.Scope | Events.Events | Registry.Registry | ServiceConfig.ServiceConfig | Instance

export type HostRequirements<R, Unlisted> = Exclude<R, RuntimeServices | PluginId<any>> | Unlisted

/**
 * Install a PluginGraph: one child Instance per node, each supervised in a fork.
 * Returns the root immediately (children may still be Pending).
 */
export const use = Effect.fnUntraced(function*<P, E, R, Unlisted>(
  graph: PluginGraph<P, E, R, Unlisted>,
  options?: UseOptions
): Effect.fn.Return<Instance, never, Registry.Registry | HostRequirements<R, Unlisted>> {
  const settings = options?.settings ?? MountSettings.make()
  const events = options?.events ?? (yield* Events.make())
  const root = yield* make({
    name: options?.name ?? "app",
    parent: options?.parent
  })
  if (isDisposeRequested(root)) return root
  yield* mountGraph(root, graph, settings, events)
  return root
})
