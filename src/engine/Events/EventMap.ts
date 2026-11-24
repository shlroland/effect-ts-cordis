/**
 * Ambient event name → `{ payload, error }` table (Cordis-style declaration merging).
 *
 * Library ships an empty interface. Plugins / apps extend it via:
 *
 * ```ts
 * declare module "effect-ts-cordis/engine/Events/EventMap" {
 *   interface EventMap {
 *     ready: {
 *       payload: { ok: boolean }
 *       error: ReadyError
 *     }
 *   }
 * }
 * ```
 *
 * After merge, `yield* Events.Events` / `Events.make()` see the augmented keys.
 * Escape hatch: {@link OpenEventsMap} via `make<OpenEventsMap>()` / `typed` / `as`.
 */
export interface EventMap {}
