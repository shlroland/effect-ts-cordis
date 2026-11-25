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
| `invoke.spec.ts`    | 2    | 0    | callable + use-site intercept + callable shadow           |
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

## C2b — remaining upstream specs (skip matrix)

Imported for the full Cordis core matrix. Bodies not ported yet; unlock when the named surface lands.

| File                      | Pass | Skip | Blocker                                                                               |
| ------------------------- | ---- | ---- | ------------------------------------------------------------------------------------- |
| `associate.spec.ts`       | 3    | 3    | nested projection + fiber-governed access green; mixin/accessor/inspect skipped       |
| `decorator.spec.ts`       | 0    | 1    | `@Inject` method decorator                                                            |
| `fiber.spec.ts`           | 0    | 24   | `FiberState` surface + `update`/`restart` + fake-timer inertia                        |
| `logger.spec.ts`          | 0    | 11   | Cordis `logger` / exporter                                                            |
| `reflect.spec.ts`         | 3    | 3    | access / inactive leak green; `Context.is` / logger mixin / `internal/status` skipped |
| `replace.spec.ts`         | 0    | 16   | `registry.replace` / fiber replace                                                    |
| `service-dispose.spec.ts` | 0    | 11   | L-Unload edge cases + concurrent cleanup parity                                       |
| `shadow.spec.ts`          | 8    | 1    | use/def shadow pairing green; same-name isolate symbol map skipped                    |
| `update.spec.ts`          | 0    | 8    | `fiber.update` / config coalescing                                                    |
| `utils.spec.ts`           | 0    | 6    | `DisposableList`                                                                      |

**Totals (C0–C2b):** **54 pass · 103 skip · 0 fail** (`bun test test/compat/cordis`).

### Suggested unlock order

1. ~~**reflect** access gates + inactive ctx~~ (partial — 3/6)
2. ~~**associate** nested projection + tracker~~ (partial — 3/6)
3. ~~**shadow**~~ (8/9; invoke callable shadow also green)
4. **service-dispose** L-Unload edges
5. **fiber** / **update** / **replace** (hot-reload cluster)
6. **logger** / **decorator** / **utils** (optional / niche)
