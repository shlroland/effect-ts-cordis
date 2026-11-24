# Known semantic divergences (Cordis ↔ L1)

Per [ADR-0001](adr/0001-effect-first-over-cordis-parity.md). In-table gaps may be patched in the Phase 2 facade; out-of-table Cordis spec failures are L1 bugs.

| Topic                      | Phase 1 L1 stance  | Notes                                                                                                                                                                                                            |
| -------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L-Unload**               | **Required**       | Provider unregister waits for dependents to finish unload                                                                                                                                                        |
| **Parent → child cascade** | **Required**       | Parent unload disposes children                                                                                                                                                                                  |
| **Committed view**         | **Required**       | Snapshot at Loading; Active/Unloading reads frozen deps; stale → reload                                                                                                                                          |
| **Inertia**                | **Required**       | Serial supervise: no reentry mid-transition; Failed waits next Registry revision then retries. Explicit targetEpoch coalescing may refine later without changing the contract                                    |
| **Isolate**                | **Required (S3)**  | Per-context isolate map + realm-keyed Registry; `EngineContext.isolate` / `Instance.use({ context })`                                                                                                            |
| **Intercept**              | **Required (S4)**  | Per-context intercept fragments + shallow merge; `EngineContext.intercept` / `yield* ServiceConfig.ServiceConfig` then `.get(name)` (not Effect `Config`)                                                        |
| **Events**                 | **Required (S5)**  | Modes + ambient `EventMap` as `{ payload, error }` per name (declaration merging). Our `serial` ≠ Cordis async-bail `serial`; `bail` is Effect-async (Cordis sync → S6)                                          |
| **Epoch as public debug**  | **Internal only**  | Wait-reason strings yes; stable epoch numbers no (Phase 1)                                                                                                                                                       |
| **S6 facade spine**        | **Landed (R0–R4)** | Single runtime: `App.launch` → `Context.from` → Cordis `provide`/`plugin(Class)`/`Service` share Registry + Instance tree with native `Plugin.*`. Polish (callable / internal get·set / spec subset) still open. |

Update this table when a divergence is intentional or when a soft item becomes required.
