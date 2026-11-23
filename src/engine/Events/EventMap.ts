/**
 * Ambient event name → payload table (Cordis-style).
 *
 * Library ships an empty interface. Plugins / apps extend it via declaration merging:
 *
 * ```ts
 * declare module "effect-ts-cordis/engine/Events/EventMap" {
 *   interface EventMap {
 *     ready: { ok: boolean }
 *   }
 * }
 * ```
 *
 * After merge, `yield* Events.Events` / `Events.make()` see the augmented keys.
 * Escape hatch for untyped names: `OpenEventsMap` via `make<OpenEventsMap>()` / `typed<OpenEventsMap>()`.
 */
export interface EventMap {}
