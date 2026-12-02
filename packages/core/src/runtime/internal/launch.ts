import { Cause, type Duration, Effect, Schema, Stream } from "effect"
import * as EngineContext from "../../engine/EngineContext.ts"
import * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import * as Logger from "../../engine/Logger.ts"
import type * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"

export interface LaunchOptions {
  readonly name?: string | undefined
  readonly context?: EngineContext.EngineContext | undefined
  readonly events?: Events.Events | undefined
  readonly logger?: Logger.Logger | undefined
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
    const settled = yield* Stream.runHead(instance.states.pipe(
      Stream.filter(({ status }) => status === "Active" || status === "Failed" || status === "Disposed")
    ))
    if (settled._tag === "Some" && settled.value.status !== "Active") {
      return yield* new ChildFailed({ name: instance.name, status: settled.value.status })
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
 * Result of {@link launch}: one L1 runtime handle.
 *
 * `provide(Registry.layer)` is internal to launch, so the ambient Context after
 * launch does not carry that Registry — callers must use `registry` here.
 * Pass this object to `Context.from` so the Cordis facade shares the same world.
 */
export interface Launched {
  readonly root: Instance.Instance
  readonly registry: Registry.Registry
  readonly events: Events.Events
  readonly logger: Logger.Logger
  readonly engineContext: EngineContext.EngineContext
}

/**
 * Mount a Plugin graph under a fresh {@link Registry.layer}, wait until every
 * child Instance is Active, then return a {@link Launched} runtime handle.
 *
 * Registers `Instance.dispose(root)` on the ambient {@link Scope}; wrap with
 * `Effect.scoped` (or an outer Scope) so teardown runs on close.
 *
 * Does not call `Effect.run*`. Cordis lifecycle emits are bridged via
 * `Context.from(launched)`, not by launch itself.
 *
 * The mount root is a structural parent (Scope / dispose cascade) and is not
 * supervised — it may remain Pending while children are Active until the
 * facade activates it for Cordis duck-typing.
 */
export const launch = (
  graph: Plugin.PluginGraph<any, any, any>,
  options?: LaunchOptions
) =>
  Effect.gen(function*() {
    const within = options?.within ?? "5 seconds"
    const registry = yield* Registry.Registry
    const engineContext = options?.context ?? EngineContext.make()
    const events = options?.events ?? (yield* Events.make())
    const logger = options?.logger ?? (yield* Logger.make())
    const root = yield* Instance.use(graph, {
      name: options?.name ?? "app",
      context: engineContext,
      events
    })

    yield* Effect.addFinalizer(() => Instance.dispose(root).pipe(Effect.provideService(Registry.Registry, registry)))

    yield* awaitChildrenActive(root, within)
    return { root, registry, events, logger, engineContext } satisfies Launched
  }).pipe(Effect.provide(Registry.layer))
