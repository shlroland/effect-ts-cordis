# Cordis core spec — compat status

Upstream: `cordiverse/cordis@bea04de` `packages/core/tests`.

## C0 — dispose / Effects

| File              | Pass | Skip | Notes                                                                           |
| ----------------- | ---- | ---- | ------------------------------------------------------------------------------- |
| `dispose.spec.ts` | 15   | 0    | Harness `createRoot` / `use` / `fiber.dispose`; `on` registers via `ctx.effect` |

## C1 — events / component / invoke / service

| File                | Pass | Skip | Notes                                                               |
| ------------------- | ---- | ---- | ------------------------------------------------------------------- |
| `events.spec.ts`    | 10   | 1    | Includes callback dispatch, receiver filtering, and async waterfall |
| `component.spec.ts` | 9    | 3    | Includes component lookup, deletion, and plain-class `Service.init` |
| `invoke.spec.ts`    | 2    | 0    | Callable + use-site intercept + callable shadow                     |
| `service.spec.ts`   | 4    | 0    | provide + traceable Counter + `ctx.accessor`                        |

## C2a — inject facade (+ C2a.1 init gate / inject-config)

| File                | Pass | Skip | Notes                                                            |
| ------------------- | ---- | ---- | ---------------------------------------------------------------- |
| `inject.spec.ts`    | 3    | 0    | `ctx.inject` wait; `{ inject, apply }`; Service.init Active gate |
| `isolate.spec.ts`   | 7    | 0    | inject admission, realm wait, own vs injected view               |
| `intercept.spec.ts` | 7    | 0    | resolveIntercept + fiber.inject config + mergeIntercept          |

## C2b — remaining upstream specs

| File                      | Pass | Skip | Blocker                                                                                  |
| ------------------------- | ---- | ---- | ---------------------------------------------------------------------------------------- |
| `associate.spec.ts`       | 5    | 1    | session associate + mixin + accessor green; inspect skipped                              |
| `decorator.spec.ts`       | 1    | 0    | `@Inject` on a class method waits for the service, then disposes with it                 |
| `fiber.spec.ts`           | 27   | 0    | Inertia, config validation, component/dispose errors, and in-place inject reload         |
| `logger.spec.ts`          | 11   | 0    | Facade over the kernel logger: buffer, exporters, caller and intercept names             |
| `reflect.spec.ts`         | 6    | 0    | Access gates, extended-context properties, and dispose during service notification       |
| `replace.spec.ts`         | 16   | 0    | `registry.replace` moves fibers onto a new component and forwards later mounts           |
| `service-dispose.spec.ts` | 15   | 0    | Dependents drain before the provider, including concurrent siblings and in-place replace |
| `shadow.spec.ts`          | 9    | 0    | use/def shadow pairing; same-name provisions resolve at the definition site              |
| `update.spec.ts`          | 13   | 0    | Coalesces to the latest config, including superseded failure and async generators        |

**Totals (C0–C2b)** · **160 pass · 5 skip · 0 fail** (`bun test test/compat/cordis`).

The five skips cover `util.inspect` output (two), event hook internals (two), and root Instance fields (one). Root disposal behavior is exercised in [`context.test.ts`](../../bridge/context.test.ts) and [`load.test.ts`](../../loader/load.test.ts).

### Suggested unlock order

1. ~~reflect / associate / shadow / service-dispose core / once / Context.is~~
2. ~~**service-dispose** remainder~~
3. ~~**associate** mixin dotted paths + accessor~~
4. ~~**update** coalescing~~ → ~~**replace**~~ → ~~**fiber** inertia + config validation~~
5. ~~**logger**~~
