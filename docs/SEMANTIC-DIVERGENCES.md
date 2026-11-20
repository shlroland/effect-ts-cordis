# Known semantic divergences (Cordis ↔ L1)

Per [ADR-0001](adr/0001-effect-first-over-cordis-parity.md). In-table gaps may be patched in the Phase 2 facade; out-of-table Cordis spec failures are L1 bugs.

| Topic                            | Phase 1 L1 stance      | Notes                                                      |
| -------------------------------- | ---------------------- | ---------------------------------------------------------- |
| **L-Unload**                     | **Required**           | Provider unregister waits for dependents to finish unload  |
| **Parent → child cascade**       | **Required**           | Parent unload disposes children                            |
| **Committed view**               | **Soft / deferred**    | May read a weaker snapshot story until tightened           |
| **Inertia**                      | **Soft / deferred**    | May allow simpler transition handling until tightened      |
| **Isolate / intercept / events** | **Out of first slice** | Single default realm for S1+S2 demo                        |
| **Epoch as public debug**        | **Internal only**      | Wait-reason strings yes; stable epoch numbers no (Phase 1) |

Update this table when a divergence is intentional or when a soft item becomes required.
