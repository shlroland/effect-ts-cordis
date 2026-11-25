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

| File                | Pass | Skip | Notes                                                              |
| ------------------- | ---- | ---- | ------------------------------------------------------------------ |
| `events.spec.ts`    | 7    | 4    | on/once/emit/bail/serial/waterfall/symbol; dispatch/filter/logger  |
| `component.spec.ts` | 7    | 4    | apply + plain-class `Service.init`; inspect/registry/hooks skipped |
| `invoke.spec.ts`    | 2    | 0    | Callable + use-site intercept + callable shadow                    |
| `service.spec.ts`   | 3    | 1    | provide + traceable Counter; accessor variants skipped             |

## C2a — inject facade (+ C2a.1 init gate / inject-config)

| File                | Pass | Skip | Notes                                                            |
| ------------------- | ---- | ---- | ---------------------------------------------------------------- |
| `inject.spec.ts`    | 3    | 0    | `ctx.inject` wait; `{ inject, apply }`; Service.init Active gate |
| `isolate.spec.ts`   | 7    | 0    | inject admission, realm wait, own vs injected view               |
| `intercept.spec.ts` | 7    | 0    | resolveIntercept + fiber.inject config + mergeIntercept          |

## C2b — remaining upstream specs

| File                      | Pass | Skip | Blocker                                                                                                     |
| ------------------------- | ---- | ---- | ----------------------------------------------------------------------------------------------------------- |
| `associate.spec.ts`       | 5    | 1    | session associate + mixin + accessor green; inspect skipped                                                 |
| `decorator.spec.ts`       | 0    | 1    | `@Inject` method decorator                                                                                  |
| `fiber.spec.ts`           | 10   | 14   | H1 dispose + update/restart + sticky-fail hold; inertia locks / config validation / leak still open         |
| `logger.spec.ts`          | 0    | 11   | Cordis `logger` / exporter                                                                                  |
| `reflect.spec.ts`         | 4    | 2    | `Context.is` + access gates; logger mixin / mid-notify dispose skipped                                      |
| `replace.spec.ts`         | 0    | 16   | `registry.replace` / fiber replace                                                                          |
| `service-dispose.spec.ts` | 11   | 4    | + in-place same-owner provide-replace (partial); logger / concurrent bar / inject reload after replace skip |
| `shadow.spec.ts`          | 8    | 1    | use/def shadow pairing green; same-name isolate symbol map skipped                                          |
| `update.spec.ts`          | 0    | 8    | `fiber.update` / config coalescing                                                                          |
| `utils.spec.ts`           | 6    | 0    | `DisposableList`                                                                                            |

**Totals (C0–C2b):** **89 pass · 73 skip · 0 fail** (`bun test test/compat/cordis`).

### Suggested unlock order

1. ~~reflect / associate / shadow / service-dispose core / utils / once / Context.is~~
2. **service-dispose** remainder (concurrent bar unload / cleanup logger / inject reload after in-place replace)
3. ~~**associate** mixin dotted paths + accessor~~
4. **fiber** H1 remainder (`update`/`restart`/inertia) → **update** → **replace**
5. **logger** / **decorator** / dispose mid-abort semantics
