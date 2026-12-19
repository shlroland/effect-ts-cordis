import { HashMap, Option } from "effect"
import { DefaultRealm, type RealmLabel } from "../../Registry/internal/realm.ts"

export type InterceptFragment = Readonly<Record<string, unknown>>

/** Realm selections and configuration fragments for a plugin mount. */
export interface MountSettings {
  readonly isolateMap: HashMap.HashMap<string, RealmLabel>
  readonly interceptMap: HashMap.HashMap<string, ReadonlyArray<InterceptFragment>>
}

/** Empty map → every service name resolves to {@link DefaultRealm}. */
export const make = (): MountSettings => ({
  isolateMap: HashMap.empty(),
  interceptMap: HashMap.empty()
})

/**
 * Derive mount settings that select a realm for `name`.
 * - omit `label` → fresh `Symbol` (independent room)
 * - pass `label` → share that implementation space
 */
export const isolate = (
  settings: MountSettings,
  name: string,
  label?: RealmLabel
): MountSettings => {
  const realm = label ?? Symbol(`isolate:${name}`)
  return {
    isolateMap: HashMap.set(settings.isolateMap, name, realm),
    interceptMap: settings.interceptMap
  }
}

/**
 * Append one plain-object fragment for `name`.
 */
export const intercept = (
  settings: MountSettings,
  name: string,
  fragment: InterceptFragment
): MountSettings => {
  const prev = Option.getOrElse(HashMap.get(settings.interceptMap, name), () => [])
  return {
    isolateMap: settings.isolateMap,
    interceptMap: HashMap.set(settings.interceptMap, name, [...prev, Object.freeze({ ...fragment })])
  }
}

/** Resolve the realm for a service name; missing shadow → DefaultRealm. */
export const realmFor = (
  settings: MountSettings,
  name: string
): RealmLabel =>
  HashMap.get(settings.isolateMap, name).pipe(
    Option.getOrElse(() => DefaultRealm)
  )

/** Intercept fragments for `name` in append order (outer → inner). */
export const interceptFragments = (
  settings: MountSettings,
  name: string
): ReadonlyArray<InterceptFragment> =>
  Option.getOrElse(
    HashMap.get(settings.interceptMap, name),
    (): ReadonlyArray<InterceptFragment> => []
  )

/** Shallow-merge intercept fragments for `name` (left → right; later keys win). */
export const resolveConfig = (
  settings: MountSettings,
  name: string
): InterceptFragment => {
  const fragments = interceptFragments(settings, name)
  const merged: Record<string, unknown> = Object.create(null)
  for (const fragment of fragments) Object.assign(merged, fragment)
  return { ...merged }
}
