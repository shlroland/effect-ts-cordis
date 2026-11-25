import { HashMap, Option } from "effect"
import { DefaultRealm, type RealmLabel } from "../../Registry/internal/realm.ts"

export type InterceptFragment = Readonly<Record<string, unknown>>

/**
 * Per-mount isolate map: service name → realm label.
 * Cheap immutable snapshots; `isolate` returns a new context.
 */
export interface EngineContext {
  readonly isolateMap: HashMap.HashMap<string, RealmLabel>
  readonly interceptMap: HashMap.HashMap<string, ReadonlyArray<InterceptFragment>>
}

/** Empty map → every service name resolves to {@link DefaultRealm}. */
export const make = (): EngineContext => ({
  isolateMap: HashMap.empty(),
  interceptMap: HashMap.empty()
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
    isolateMap: HashMap.set(ctx.isolateMap, name, realm),
    interceptMap: ctx.interceptMap
  }
}

/**
 * Append one plain-object fragment for `name`.
 * TODO(S4): append onto existing fragments (current stub replaces — chained merge red).
 */
export const intercept = (
  ctx: EngineContext,
  name: string,
  fragment: InterceptFragment
): EngineContext => {
  const prev = Option.getOrElse(HashMap.get(ctx.interceptMap, name), () => [])
  return {
    isolateMap: ctx.isolateMap,
    interceptMap: HashMap.set(ctx.interceptMap, name, [...prev, fragment])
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

/** Intercept fragments for `name` in append order (outer → inner). */
export const interceptFragments = (
  ctx: EngineContext,
  name: string
): ReadonlyArray<InterceptFragment> =>
  Option.getOrElse(
    HashMap.get(ctx.interceptMap, name),
    (): ReadonlyArray<InterceptFragment> => []
  )

/** Shallow-merge intercept fragments for `name` (left → right; later keys win). */
export const resolveConfig = (
  ctx: EngineContext,
  name: string
): InterceptFragment => {
  const fragments = interceptFragments(ctx, name)
  const acc: Record<string, unknown> = {}
  for (const frag of fragments) {
    Object.assign(acc, frag)
  }
  return acc
}
