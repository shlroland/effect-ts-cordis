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

### Bridge tweaks from C0

- `ctx.on` → `ctx.effect` with label `ctx.on("…")` (getEffects tree)
- Sync `dispose()` runs LIFO immediately when setup is sync
