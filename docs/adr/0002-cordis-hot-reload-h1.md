# S6.H1 — Cordis hot-reload plane (FiberState / update / restart)

**Status:** Accepted — implementation in progress\
**Date:** 2026-11-25

## Context

Full Cordis upstream spec parity is required for dsh ecosystem compatibility.
`fiber.spec` / `update.spec` / `replace.spec` (48 skips) need a Cordis **Fiber
control plane** on top of L1 `Instance` + `supervise`.

## Decision

Ship in three vertical slices:

| Slice  | Scope                                                                                                       | Approx unlocks |
| ------ | ----------------------------------------------------------------------------------------------------------- | -------------- |
| **H1** | `FiberState`, dispose status sequence, `fiber.update`/`restart`, inertia-lite coalescing, `internal/update` | ~10–12         |
| **H2** | Fake-timer inertia locks, concurrent update settlement, config `ValidationError`, `fiber.leak`              | ~14–18         |
| **H3** | Cordis component `registry.replace` + Runtime fiber lists                                                   | 16             |

L1 keeps Effect-first Instance/Scope. Cordis Promise `inertia` / numeric
`FiberState` live in the **bridge**. Cordis-mounted nodes that fail apply get a
**sticky error** so registry refresh does not auto-retry (fiber.spec parity);
native Plugin graphs may keep current Failed→Loading retry.

## Consequences

- `Instance.dispose` from Active emits `Unloading` then `Disposed` (compat
  `internal/status` sequence).
- Config reload is a serial bridge worker, not a second state machine in L1.
- `registry.replace` is a separate S6 component table — not L1 service Registry.
