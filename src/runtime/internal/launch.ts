import { Cause, type Duration, Effect, Schema } from "effect"
import type * as EngineContext from "../../engine/EngineContext.ts"
import type * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import type * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"

export interface LaunchOptions {
  readonly name?: string | undefined
  readonly context?: EngineContext.EngineContext | undefined
  readonly events?: Events.Events | undefined
  /** How long to wait for each child to become Active. Default: `"5 seconds"`. */
  readonly within?: Duration.Input | undefined
}

export class LaunchTimeout extends Schema.TaggedError<LaunchTimeout>()("LaunchTimeout", {
  name: Schema.String,
  within: Schema.String
}) {}
export class ChildFailed extends Schema.TaggedError<ChildFailed>()("ChildFailed", {
  name: Schema.String,
  status: Instance.InstanceStatus
}) {}

const awaitStatus = (
  instance: Instance.Instance,
  within: Duration.Input
) =>
  Effect.gen(function*() {
    while (true) {
      const status = yield* instance.status
      if (status === "Active") {
        break
      }

      if (status === "Failed") {
        return yield* new ChildFailed({ name: instance.name, status })
      }

      yield* Effect.sleep("5 millis")
    }
  }).pipe(
    Effect.timeout(within),
    Effect.mapError((e) =>
      Cause.isTimeoutError(e) ? new LaunchTimeout({ name: instance.name, within: String(within) }) : e
    )
  )

const awaitActive = (instance: Instance.Instance, within: Duration.Input) => awaitStatus(instance, within)

const awaitChildrenActive = (root: Instance.Instance, within: Duration.Input) =>
  Effect.gen(function*() {
    const children = yield* root.children
    for (const child of children) {
      yield* awaitActive(child, within)
    }
  })

/**
 * Result of {@link launch}: root Instance plus the Registry that backs it.
 *
 * `provide(Registry.layer)` is internal to launch, so the ambient Context after
 * launch does not carry that Registry — callers must use `registry` here.
 */
export interface Launched {
  readonly root: Instance.Instance
  readonly registry: Registry.Registry
}

/**
 * Mount a Plugin graph under a fresh {@link Registry.layer}, wait until every
 * child Instance is Active, then return `{ root, registry }`.
 *
 * Registers `Instance.dispose(root)` on the ambient {@link Scope}; wrap with
 * `Effect.scoped` (or an outer Scope) so teardown runs on close.
 *
 * Does not call `Effect.run*`. Does not emit built-in lifecycle events
 * (application EventMap / S6 Cordis facade later).
 *
 * The mount root is a structural parent (Scope / dispose cascade) and is not
 * supervised — it may remain Pending while children are Active.
 */
export const launch = (
  graph: Plugin.PluginGraph<any, any, any>,
  options?: LaunchOptions
) =>
  Effect.gen(function*() {
    const within = options?.within ?? "5 seconds"
    const registry = yield* Registry.Registry
    const root = yield* Instance.use(graph, {
      name: options?.name ?? "app",
      context: options?.context,
      events: options?.events
    })

    yield* Effect.addFinalizer(() => Instance.dispose(root))

    yield* awaitChildrenActive(root, within)
    return { root, registry } satisfies Launched
  }).pipe(Effect.provide(Registry.layer))
