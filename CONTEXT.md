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

**Registry**:
The realm-keyed table of provided services that Instances wait on and publish into.
_Avoid_: service map, context store, global container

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
The rule that an in-flight Instance transition is not re-entered; a newer target epoch queues until the current transition finishes.
_Avoid_: reentrant reload, stacked overlapping transitions

**Default realm**:
The single isolate space used when no `isolate` API is in play (S1+S2). All provides/gets share one realm until S3.
_Avoid_: global service table (services are still realm-keyed; there is just one key)
