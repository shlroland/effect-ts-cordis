# Effect-first over Cordis parity in L1

Phase 1 optimizes for Effect idioms (Scope, Layer, structured concurrency). Where Cordis lifecycle semantics conflict with those idioms, we prefer Effect and record the gap in a **known semantic divergence table**. Phase 2 may patch compatibility in the facade for in-table gaps; out-of-table Cordis spec failures are treated as L1 bugs. This reverses the earlier “semantics always win in the kernel” default so we do not force non-Effect shapes into the engine just to mirror Cordis.

**Non-negotiable in Phase 1 L1 anyway:** L-Unload and parent→child dispose cascade (needed for the hot up/down demo). Committed view and inertia may be simplified or deferred and listed as divergences until tightened.
