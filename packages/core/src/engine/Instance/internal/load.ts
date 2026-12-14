import { Effect, Scope } from "effect"
import * as Events from "../../Events.ts"
import * as MountSettings from "../../MountSettings.ts"
import type { PluginNode } from "../../Plugin/internal/graph.ts"
import type { Registry, ServiceOwner } from "../../Registry/internal/core.ts"
import * as ServiceConfig from "../../ServiceConfig.ts"
import type { CommittedView } from "./committed.ts"
import { Current } from "./current.ts"
import type { Instance } from "./lifecycle.ts"

/** Run a node's effect with Registry deps + Scope injected, then register its provides. */
export const load = Effect.fnUntraced(function*(
  registry: Registry,
  node: PluginNode<any, any, any>,
  scope: Scope.Scope,
  committed: CommittedView,
  settings: MountSettings.MountSettings,
  events: Events.Events,
  owner?: Instance
): Effect.fn.Return<void, unknown> {
  let runnable: Effect.Effect<unknown, unknown, any> = node.effect
  for (const { tag, value } of committed) {
    runnable = Effect.provideService(runnable, tag, value)
  }
  runnable = runnable.pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(settings)),
    Effect.provideService(Events.Events, events)
  )
  // Optional ambient: Cordis childCtx; native Plugin.effect/gen may ignore.
  if (owner !== undefined) {
    runnable = Effect.provideService(runnable, Current, owner)
  }
  // Requirements come from Registry; residual ambient R is the host's job (same as Instance.use boundary).
  const value = yield* (runnable as Effect.Effect<unknown, unknown>)
  const serviceOwner: ServiceOwner | undefined = owner === undefined
    ? undefined
    : { id: owner.id, name: owner.name, status: owner.status, scope: owner.scope }
  for (const tag of node.provides) {
    const realm = MountSettings.realmFor(settings, tag.pluginKey)
    yield* Effect.uninterruptible(Effect.gen(function*() {
      const generation = yield* registry.provide(tag, value, realm, serviceOwner)
      yield* Scope.addFinalizer(scope, registry.withdrawAtGeneration(tag, realm, generation))
    }))
  }
})
