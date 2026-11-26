# S6.H1 — Cordis hot-reload plane (FiberState / update / restart)

**Status:** Superseded for reload ownership and acceptance criteria by the [DSH bridge plan](../DSH-BRIDGE-PLAN.md).\
**Date:** 2026-11-25

The Instance supervisor now handles first activation and reload. The facade maps Cordis configuration hooks, states, and Promise completion to that lifecycle. The pinned DSH storage plugins verify configuration reload and withdrawal through direct mounts and the original Loader's entry updates. See the [verification record](../DSH-BRIDGE-PLAN.md#验证记录).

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
