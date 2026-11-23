import { HashMap, Option } from "effect"
import { DefaultRealm, type RealmLabel } from "../../Registry/internal/realm.ts"

/**
 * Per-mount isolate map: service name → realm label.
 * Cheap immutable snapshots; `isolate` returns a new context.
 */
export interface EngineContext {
  readonly isolateMap: HashMap.HashMap<string, RealmLabel>
}

/** Empty map → every service name resolves to {@link DefaultRealm}. */
export const make = (): EngineContext => ({
  isolateMap: HashMap.empty()
})

/**
 * Derive a child context that shadows `name`'s realm.
 * - omit `label` → fresh `Symbol` (independent room)
 * - pass `label` → share that implementation space
 */
export const isolate = (
  ctx: EngineContext,
  name: string,
  label?: RealmLabel
): EngineContext => {
  const realm = label ?? Symbol(`isolate:${name}`)
  return {
    isolateMap: HashMap.set(ctx.isolateMap, name, realm)
  }
}

/** Resolve the realm for a service name; missing shadow → DefaultRealm. */
export const realmFor = (
  ctx: EngineContext,
  name: string
): RealmLabel =>
  HashMap.get(ctx.isolateMap, name).pipe(
    Option.getOrElse(() => DefaultRealm)
  )
