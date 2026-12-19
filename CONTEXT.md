# effect-ts-cordis

Effect-first plugin runtime whose domain models Cordis-style hot loading without using Cordis names in the kernel.

## Language

**Instance**:
A plugin lifecycle unit owned by this engine. Statuses: Pending, Loading, Active, Unloading, Failed, Disposed. Corresponds to what Cordis calls a Fiber. After L-Unload for missing deps it returns to Pending (recoverable); Loading errors land in Failed.
_Avoid_: Fiber (for this concept), plugin handle, runtime node

**Fiber**:
An Effect concurrency unit only (`Effect.Fiber`). Never a plugin lifecycle object in this domain.
_Avoid_: using Fiber to mean Instance

**Scope**:
An Effect resource boundary (`Effect.Scope`) held by an Instance; finalizers run when the Instance disposes or otherwise closes that Scope.
_Avoid_: calling Scope the plugin state machine

**Effect disposer**:
One `ctx.effect` registration, split into three roles. `cleanup` is that registration's child Scope and holds the user function. `dispose` is the function returned to the caller; calling it closes `cleanup`. `release` is the finalizer on the owning fiber's Scope. Unload always runs `release`. `release` closes `cleanup` only while `dispose` is still in that fiber's ownership set. `fiber.leak` removes it from the set and does not call it. A later `ctx.effect` that returns the same function calls it directly, so the user function runs from that later close.
_Avoid_: a removable finalizer list inside the kernel Scope; treating `dispose` as Instance dispose

**Registry**:
The authoritative table of service bindings for a runtime. Native and Cordis plugins in that runtime share it.
_Avoid_: service map, context store, global container, Cordis component registry

**Service binding**:
One registration of a named service in a Realm, with its own identity, a value, and a provider when one is known. A value can change within the same registration, and consecutive registrations of the same service have separate identities.

**Cordis component registry**:
The Cordis `ctx.registry` API for looking up, mounting, and removing plugin components. A component can have multiple mounted Instances.
_Avoid_: service Registry

**Plugin**:
A graph node with `requirements` (inbound deps) and `provides` (outbound services), composed like Layer then mounted once via the Instance host.
_Avoid_: bare Layer-as-hot-reload, hand-written inject arrays on the native path

**L-Unload**:
The rule that unregistering a provided service first notifies and waits for dependent Instances to finish unloading before the provider finishes its own unload.
_Avoid_: fire-and-forget teardown, “drop service and hope”

**Committed view**:
The frozen dependency snapshot an Instance reads while Active (and while Unloading), taken when it entered Loading.
_Avoid_: live Registry reads that change mid-Active

**Inertia**:
The rule that an in-flight Instance transition is not re-entered; a newer target epoch queues until the current transition finishes. A load runs to completion. If its snapshot is stale at the end, the Instance unloads without becoming Active, then loads again when its dependencies are present.
_Avoid_: reentrant reload, stacked overlapping transitions, cancelling an in-flight load when a dependency changes

**Default realm**:
The realm used when the mount has no isolate entry for the service name. Calling `MountSettings.isolate` without a label creates a fresh realm.
_Avoid_: global service table (slots are always realm-keyed)

**Realm**:
The implementation space key for a provided service (`serviceName` + realm label). Same label ⇒ shared impl; different labels ⇒ independent provides/gets.
_Avoid_: isolate table (global), namespace, bucket

**Mount settings**:
The realm selections and service configuration fragments passed to `App.launch` or `Instance.use` via `settings`. A graph shares these settings across its nodes. A Cordis Context can derive new settings while retaining its Instance.

**Isolate map**:
An immutable `HashMap<ServiceName, RealmLabel>` in the mount settings. `MountSettings.isolate(settings, name, label?)` selects a realm for one service.
_Avoid_: IsolateTable, mutable global shadow store

**Intercept map**:
An immutable `HashMap<ServiceName, ReadonlyArray<InterceptFragment>>` in the mount settings. `MountSettings.intercept(settings, name, fragment)` appends a fragment. `resolveConfig` shallow-merges the fragments in order, with later keys taking precedence.
_Avoid_: Effect `Config` / `ConfigProvider` (those are for env-style app config), method AOP

**ServiceConfig**:
Effect Context service injected at Instance Loading so plugin bodies can `yield* ServiceConfig.ServiceConfig` then `cfg.get(serviceName)` and read the mount's merged intercept fragments.
_Avoid_: reading config only via sync MountSettings helpers in plugin business code; Cordis Proxy `ctx.xxx.config` (Phase 2 facade)

**InterceptFragment**:
A plain object (`Readonly<Record<string, unknown>>`) used as one intercept layer. Non-objects are out of scope for v1.
_Avoid_: arrays, scalars, or class instances as fragments

**EventMap**:
Ambient empty interface for event name → `{ payload, error }` specs (Cordis-style declaration merging). Plugins/apps extend with `declare module "@etsc/core/event-map" { interface EventMap { ready: { payload: …; error: … } } }`. Default for `Events.make()` / `yield* Events.Events`. Helpers: `EventPayload` / `EventError` / `EventSpec`.
_Avoid_: flat payload-only entries; putting sample events in library core; augmenting the barrel instead of `EventMap.ts`

**Events**:
Ref-backed listener hub (`on` / `emit` / `parallel` / `serial` / `bail` / `waterfall`) as a `Context.Service`. Listeners register under `Scope` and drop on Scope close. Typed as `Events<M>` from ambient `EventMap` (or `as` / `typed` / `OpenEventsMap`). Per-event payload/error come from the map; call-site `AE` defaults to that event's `error`. `bail` stops on the first `isBailed` success value; `waterfall` passes optional `next` into the same `on` handlers and ends at `inner` unless vetoed.
_Avoid_: PubSub/SubscriptionRef as the dispatch core; module-level `Events.on` free helpers; treating call-site `AE` as a runtime proof of listener errors; conflating our `serial` (run all in order) with Cordis `serial` (async bail); library-built-in lifecycle event names (app EventMap or S6 facade)

**App**:
Native bootstrap sugar (`App.launch`): default `Registry.layer` + `Instance.use` + wait until every child Instance is Active; returns `{ root, registry, events, logger, mountSettings }`; disposes the root when the ambient Scope closes. Typed failures: `LaunchTimeout`, `ChildFailed`. Not the Cordis facade.
_Avoid_: custom Registry inject on launch (use `Instance.use` + your Layer); built-in `ready` / system emits; calling `Effect.run*` inside the library

**Mount root**:
The Instance created by `Instance.use` / `App.launch` as the parent of plugin-node children. Holds Scope for dispose cascade only; it is not supervised and need not become Active when children are Active.
_Avoid_: treating root Pending as a failed launch; requiring root Active for “app ready”

**Native plugin paradigm (S7)**:
Post–Cordis-facade guidance for first-party plugins: Effect/Plugin/`App.launch` as the default author path; Cordis Proxy only when consuming ecosystem plugins. Documented under ARCHITECTURE S7 (guide + examples); optional `$` inject is DX, not required for S7.
_Avoid_: treating Cordis `ctx.plugin` as the default for new in-repo plugins after S6

### Agent runtime

**Tool registry**:
The shared collection of tool registrations exposed through Effect `Tools` and, in a mixed runtime, Cordis `ctx.tools`. Each registration belongs to the plugin or scope that registered it.

**Tool scope**:
The visibility boundary for tool registrations. A child scope can inherit tools from its parent, restrict the inherited tools, and register its own tools.

**Resolved tool set**:
The tool definitions available to an agent for a model step after applying scope restrictions and registration conditions. The model's tool descriptions and execution lookup use this same set.

**AgentLoop**:
The coordination of model requests, tool calls, and tool results across steps. One driver; tool start and input admission are the loop strategy. See [AGENT-LOOP.md](docs/AGENT-LOOP.md).

**Model reference**:
A [Model.Ref](docs/adr/0009-model-reference.md) identifies an application provider route, a model ID on that route, and an optional reasoning effort. A native Agent captures its selection at creation. A summary request has its own selection.

**Model catalog**

A [Model.Catalog](packages/agent-runtime/src/Model.ts) lists the models advertised by one provider. Each `Model.Info` has a unique ID within that catalog and may describe token limits and reasoning efforts. The provider decides whether it accepts an unlisted ID.

**Token measurement**:
An estimate of the input size of one model request, including the assembled prompt and the resolved tool definitions. [TokenMeter](docs/adr/0008-token-meter.md) computes it. ContextCompaction decides whether it fits the available budget.

**Inbox**:
The pending inputs for one Agent. Each input has a target that determines the boundary at which the AgentLoop can claim it.

**Withdrawal**:
The removal of a pending input from the Inbox before the AgentLoop claims it.

**Session**:
A conversation with its own identity, lifecycle, and ordered, append-only event log. Conversation history and projections are derived from that log.

**Revert**:
A change to the current Session history that returns to the boundary before a Turn. Earlier history remains available.

**History segment**:
A sequence of Session records with an optional reference to a retained prefix of an earlier segment. The current segment and its inherited prefixes determine the current conversation history.

See the DSH compatibility boundaries and native behavior targets for [Tools and AgentLoop](docs/MIXED-PLUGIN-PLAN.md#原生-tools-和-agentloop) and [Session](docs/MIXED-PLUGIN-PLAN.md#原生-session-对标目标).
