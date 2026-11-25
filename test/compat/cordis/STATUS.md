# Cordis core spec — compat status

Upstream: `cordiverse/cordis@bea04de` `packages/core/tests`.

## C0 — dispose / Effects

| File              | Pass | Skip | Notes                                                                           |
| ----------------- | ---- | ---- | ------------------------------------------------------------------------------- |
| `dispose.spec.ts` | 9    | 6    | Harness `createRoot` / `use` / `fiber.dispose`; `on` registers via `ctx.effect` |

### Skips (dispose)

| Case                                                          | Reason                                                               |
| ------------------------------------------------------------- | -------------------------------------------------------------------- |
| `async yield 2/3 (aborted)`, `async yield (aborted, finally)` | Mid-setup abort: we await full setup before LIFO dispose             |
| `async return/yield with error`, `async yield invalid effect` | Cordis disposer is thenable for setup failure; ours is disposer-only |

## C1 — events / component / invoke / service

| File                | Pass | Skip | Notes                                                     |
| ------------------- | ---- | ---- | --------------------------------------------------------- |
| `events.spec.ts`    | 5    | 5    | on/emit/bail/serial/waterfall/symbol; once/filter skipped |
| `component.spec.ts` | 6    | 5    | apply fn/object/plugin/nested; inspect/registry skipped   |
| `invoke.spec.ts`    | 1    | 1    | callable + use-site intercept; shadow skipped             |
| `service.spec.ts`   | 1    | 3    | basic provide; warn/set/accessor skipped                  |

## C2a — inject facade (+ C2a.1 init gate / inject-config)

| File                | Pass | Skip | Notes                                                            |
| ------------------- | ---- | ---- | ---------------------------------------------------------------- |
| `inject.spec.ts`    | 3    | 0    | `ctx.inject` wait; `{ inject, apply }`; Service.init Active gate |
| `isolate.spec.ts`   | 7    | 0    | inject admission, realm wait, own vs injected view               |
| `intercept.spec.ts` | 7    | 0    | resolveIntercept + fiber.inject config + mergeIntercept          |

### Bridge tweaks

- `ctx.use` / `ctx.inject` / `ctx.get`
- Mount settles on Active **or** Pending+waitReason
- Fiber inject meta + Proxy admission; isolate cuts inject walk
- Registry `strict` get + `notify()` on Active (Service.init gate)
- `Service.resolveIntercept` / `mergeIntercept` + def-site `runWithDefSite`
- `provide` disposer is thenable (L-Unload may await dependents)
