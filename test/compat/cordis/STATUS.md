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

## C1 — isolate / intercept / events / component / invoke / service

| File                | Pass | Skip | Notes                                                                   |
| ------------------- | ---- | ---- | ----------------------------------------------------------------------- |
| `isolate.spec.ts`   | —    | —    | Moved forward under C2a (all inject isolation cases green)              |
| `intercept.spec.ts` | 1    | 6    | Context intercept merge; inject-config / resolveIntercept still skipped |
| `events.spec.ts`    | 5    | 5    | on/emit/bail/serial/waterfall/symbol; once/dispatch/filter skipped      |
| `component.spec.ts` | 6    | 5    | apply fn/object/plugin/nested; inspect/registry/init skipped            |
| `invoke.spec.ts`    | 1    | 1    | callable + use-site intercept; shadow skipped                           |
| `service.spec.ts`   | 1    | 4    | basic provide; init gate / accessor skipped                             |

## C2a — inject facade

| File              | Pass | Skip | Notes                                                                           |
| ----------------- | ---- | ---- | ------------------------------------------------------------------------------- |
| `inject.spec.ts`  | 2    | 1    | `ctx.inject` + `{ inject, apply }` wait; Service.init Active-gate still skipped |
| `isolate.spec.ts` | 7    | 0    | inject admission, realm wait, own-provision vs injected view                    |

### Bridge tweaks from C0/C1/C2a

- `ctx.on` → `ctx.effect` with label `ctx.on("…")` (getEffects tree)
- Sync `dispose()` runs LIFO immediately when setup is sync
- `ctx.use` alias of `ctx.plugin`
- Events: symbol event names (Symbol id without stringifying Symbol)
- `getTraceable` wraps Services (incl. callables); use-site `this.ctx` + `symbols.original`
- `createCallable` receiver: typeof `"function"` Proxies count as tracker carriers
- Harness: outer Proxy for `use` / re-wrap isolate·intercept·extend (inner Context Proxy rejects `set`)
- `ctx.inject(deps, cb)` → `use({ inject, apply })`; mount settles on Active **or** Pending+waitReason
- Fiber inject meta + Proxy admission (root unrestricted; isolate cuts inject walk)
- `provide` disposer is thenable (L-Unload may await dependents)
