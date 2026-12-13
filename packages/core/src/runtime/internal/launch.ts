import { type Duration, Effect, Scheduler, Schema, type Scope, Stream } from "effect"
import * as Events from "../../engine/Events.ts"
import * as Instance from "../../engine/Instance.ts"
import { mountGraph } from "../../engine/Instance/internal/use.ts"
import * as Logger from "../../engine/Logger.ts"
import * as MountSettings from "../../engine/MountSettings.ts"
import type * as Plugin from "../../engine/Plugin.ts"
import * as Registry from "../../engine/Registry.ts"
import type * as ServiceConfig from "../../engine/ServiceConfig.ts"

export interface LaunchOptions {
  readonly name?: string | undefined
  /** Realm selections and service configuration shared by the graph and its Cordis facade. */
  readonly settings?: MountSettings.MountSettings | undefined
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

const childFailure = (child: Instance.Instance, status: Instance.InstanceStatus) =>
  status === "Failed" || status === "Disposed" ? new ChildFailed({ name: child.name, status }) : undefined

const awaitChildrenActive = (children: ReadonlyArray<Instance.Instance>, within: Duration.Input) => {
  // Child status reads are synchronous. Keep just the scan in one scheduler turn.
  const firstWaiting = Effect.gen(function*() {
    let waiting: Instance.Instance | undefined
    for (const child of children) {
      const status = yield* child.status
      const failure = childFailure(child, status)
      if (failure !== undefined) return yield* failure
      if (status !== "Active") waiting ??= child
    }
    return waiting
  }).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true))

  const awaitReady = Effect.gen(function*() {
    for (;;) {
      const waiting = yield* firstWaiting
      if (waiting === undefined) return
      yield* waiting.states.pipe(
        Stream.filter(({ status }) => status === "Active"),
        Stream.runHead,
        Effect.timeoutOrElse({
          duration: within,
          orElse: () => Effect.fail(new LaunchTimeout({ name: waiting.name, within: String(within) }))
        })
      )
    }
  })
  const watchFailures = Effect.forEach(children, (child) =>
    child.states.pipe(Stream.runForEach(({ status }) => {
      const failure = childFailure(child, status)
      return failure === undefined ? Effect.void : Effect.fail(failure)
    })), { concurrency: "unbounded", discard: true })
  return Effect.raceFirst(awaitReady, watchFailures)
}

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
  readonly mountSettings: MountSettings.MountSettings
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
type RuntimeServices = Scope.Scope | Events.Events | Registry.Registry | ServiceConfig.ServiceConfig | Instance.Instance

export const launch = <P, E, R, Unlisted>(
  graph: Plugin.PluginGraph<P, E, R, Unlisted>,
  options?: LaunchOptions
): Effect.Effect<
  Launched,
  ChildFailed | LaunchTimeout,
  Scope.Scope | Exclude<R, RuntimeServices | Plugin.PluginId<any>> | Unlisted
> =>
  Effect.gen(function*() {
    const within = options?.within ?? "5 seconds"
    const registry = yield* Registry.Registry
    const mountSettings = options?.settings ?? MountSettings.make()
    const events = options?.events ?? (yield* Events.make())
    const logger = options?.logger ?? (yield* Logger.make())
    const root = yield* Effect.acquireRelease(Instance.make({ name: options?.name ?? "app" }), Instance.dispose)
    const children = yield* mountGraph(root, graph, mountSettings, events)
    yield* awaitChildrenActive(children, within)
    return { root, registry, events, logger, mountSettings } satisfies Launched
  }).pipe(Effect.provide(Registry.layer))
