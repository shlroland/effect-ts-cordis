## Problem Statement

Authors need an Effect-native plugin runtime that can hot-start and hot-stop plugins when services appear or disappear in a Registry—without hanging timers, and without a Cordis Proxy facade yet. Today the repo only has a stub Instance (active/disposed + Scope) and an example-only Plugin.gen probe; there is no end-to-end S1+S2 behavior to build against.

## Solution

Ship the first demonstrable slice (S1+S2): a full Instance status machine bound to Scope, a default-realm Registry shared by bare provide/get and Plugin graph provides, Plugin composition (`service` / `gen|effect` / `provide|merge*`) mounted once via `Instance.use`, L-Unload + parent→child cascade, wait-reason debugging, and typed lifecycle errors—verified through one Native Runtime Surface seam. Cordis facade, isolate, intercept, and events stay out of this slice. Effect idioms win over Cordis parity where they conflict (ADR-0001); soft gaps stay in the semantic divergence table.

## User Stories

1. As a library author, I want a root Instance and Registry I can construct inside `Effect.gen`, so that I control the runtime without the kernel calling `runPromise`.
2. As a library author, I want Registry `provide` / `get` / unregister on the default realm, so that I can mount and remove services by hand.
3. As a library author, I want `Plugin.service` branded tags, so that `yield*` dependencies are recognizable for hot-load requirements.
4. As a library author, I want `Plugin.gen` (and `effect`) to probe requirements at definition time, so that I do not hand-write inject arrays on the native path.
5. As a library author, I want `Plugin.provide` / `merge` / `mergeAll` with Effect `Pipeable`, so that I can compose a multi-node graph like Layer.
6. As a library author, I want a single `Instance.use(graph)` call, so that the whole graph mounts without repeated leaf `use` calls.
7. As a plugin author, I want my Plugin node’s `provides` registered into the same Registry as bare provide, so that mount and Plugin paths stay dual-mode.
8. As a plugin author, I want my Instance to stay Pending until requirements are satisfied, so that Loading does not start too early.
9. As a plugin author, I want Loading→Active only after the runner succeeds, so that failed setup does not look healthy.
10. As a plugin author, I want Loading failures to land in Failed with a typed lifecycle error, so that I can distinguish lifecycle failure from business `E`.
11. As a plugin author, I want Active plugins to use provided services, so that dependent work actually runs.
12. As an operator, I want unregistering a provider to trigger L-Unload on dependents first, so that teardown order is safe.
13. As an operator, I want dependent Scope finalizers to finish before the provider finishes unload, so that resources are not cut mid-use.
14. As an operator, I want dependents to return to Pending after L-Unload when deps are missing, so that they can recover without rebuilding Instances.
15. As an operator, I want re-providing a dependency to move Pending plugins back through Loading→Active, so that hot restart works.
16. As an operator, I want parent Instance dispose to cascade Disposed to children, so that trees do not leak.
17. As an operator, I want no hanging timers after unload/dispose, so that process shutdown stays clean.
18. As a debugger, I want a wait-reason string when an Instance is Pending, so that I can see which service it is waiting for.
19. As a debugger, I want status to be observable for each Instance, so that I can assert lifecycle in tests.
20. As a maintainer, I want committed view and inertia allowed to be soft in this slice, so that Effect-first delivery is not blocked (divergence table).
21. As a maintainer, I want isolate / intercept / events out of this slice, so that the first demo stays focused.
22. As a maintainer, I want epoch numbers kept internal, so that debug contracts do not freeze on supervisor internals.
23. As a learner implementing this by hand, I want the work split into coachable tickets later, so that an agent guides me step-by-step instead of dumping a finished tree.
24. As a future Cordis migrator, I want L1 semantics strong enough for L-Unload and cascade now, so that Phase 2 facade work is not inventing the lifecycle from scratch.
25. As a future Cordis migrator, I want known divergences documented, so that Phase 2 spec failures can be classified as in-table (facade) vs out-of-table (L1 bug).

## Implementation Decisions

- Respect ADR-0001 (Effect-first); update `docs/SEMANTIC-DIVERGENCES.md` if soft items change.
- Use glossary terms: Instance, Scope, Registry, Plugin, L-Unload, default realm—never Fiber for plugin lifecycle.
- Build L1 engine modules for Instance state machine + Scope binding, Registry (default realm), and supervision sufficient for requirements/ready/unload (epoch may stay internal).
- Build L2 runtime modules for Plugin (`service`, `gen`/`effect`, `provide`/`merge*`, Pipeable) and `Instance.use` mounting a graph once.
- Root entry for this slice: explicit Instance + Registry inside `Effect.gen`; no `App.launch` required yet; kernel must not call `Runtime.runPromise`.
- Instance statuses: Pending, Loading, Active, Unloading, Failed, Disposed (full set). Missing deps after L-Unload → Pending; Loading runner error → Failed.
- Hard semantics: L-Unload; parent→child dispose cascade. Soft: committed view; inertia.
- Dual-mode Registry: bare provide/unregister and Plugin `provides` both notify dependents.
- Lifecycle failures: `Schema.TaggedError` (or equivalent typed errors), distinct from business effect errors.
- Export the native Phase 1 API from the package entry; keep Cordis bridge modules empty/out of scope.
- Move Plugin.gen probe behavior from the example into the real Plugin module; example may become a thin consumer later.
- Existing stub Instance (active/disposed only) is replaced/extended to the full status model.

## Testing Decisions

- Good tests assert external behavior only through the **Native Runtime Surface** seam: construct root Instance + Registry; `provide`/`get`/unregister; compose Plugins; `Instance.use`; observe status; wait-reason; finalizer/timer cleanliness. Do not assert supervisor epoch queues, internal HashMaps, or committed-view snapshot shapes in this slice.
- One primary seam for all five acceptance scenarios (plus cascade). Prefer this over new low-level seams.
- Prior art: `test/engine/instance.test.ts` covers dispose→finalizer on the old stub—keep or fold into Runtime Surface tests; new S1+S2 cases should not make the stub the long-term seam.
- Acceptance scenarios to nail:
  1. provide Database → Bot requirements met → Bot Active and can use DB  
  2. remove Database → Bot Unloading (finalizers complete) → Pending; no hanging timers  
  3. provide Database again → Bot Active again  
  4. Bot Loading throws → Failed; Pending wait-reason visible when waiting  
  5. parent dispose → child Disposed  

## Out of Scope

- S3 isolate realms, S4 intercept config merge, S5 event modes, S6 Cordis facade / Proxy / Promise bridge
- Hardening committed view and inertia to Cordis parity (soft / divergence table)
- Public epoch debug API; `App.launch` sugar; `Plugin.layer` dual-path beyond what’s needed for the minimal native set
- AFK agent completing the implementation unattended (this effort is **human-implemented with coach guidance**)

## Further Notes

- **Implementation mode:** Human (Roland) implements step-by-step; the agent coaches (what to write next, how to test, review diffs) and does **not** land the full feature in one shot unless explicitly asked later.
- Spec publish label intent: `ready-for-human` (guided build). After `/to-tickets`, work tickets blockers-first.
- References: `CONTEXT.md`, `docs/ARCHITECTURE.md` (first demonstrable slice), `docs/SEMANTIC-DIVERGENCES.md`, `docs/adr/0001-effect-first-over-cordis-parity.md`.
- Test seam confirmed for this spec: **Native Runtime Surface** (single primary seam).
