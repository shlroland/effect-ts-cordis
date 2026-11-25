/**
 * Cordis `fiber.inject` admission — bridge-only metadata on Instance.
 * Root fibers are unchecked; plugin fibers admit names in `inject` (walk parents).
 */
import * as Instance from "../../engine/Instance.ts"
import type { CordisInject } from "./pluginEntry.ts"

export type FiberInjectMeta = {
  /** Root / launch fiber — Proxy get is unrestricted (Cordis `!fiber.runtime`). */
  readonly isRoot: boolean
  /** Declared inject map (keys = service names; values = optional intercept config). */
  readonly inject: Readonly<Record<string, unknown>>
  /** Mounting Context's fiber (Cordis `fiber.parent.fiber`). */
  readonly parent?: Instance.Instance
}

const metaByFiber = new WeakMap<Instance.Instance, FiberInjectMeta>()

/**
 * Fibers whose Scope is currently closing (effect disposers still running).
 * Dispose announces `Disposed` before {@link Scope.close}; inject access must
 * still succeed during that window (Cordis Unloading), then fail afterwards.
 */
const closingFibers = new WeakSet<Instance.Instance>()

export const markFiberClosing = (fiber: Instance.Instance): void => {
  closingFibers.add(fiber)
}

export const clearFiberClosing = (fiber: Instance.Instance): void => {
  closingFibers.delete(fiber)
}

export const isFiberClosing = (fiber: Instance.Instance): boolean =>
  closingFibers.has(fiber) || Instance.isDisposing(fiber)

/** Which Instance `provide`d a Registry slot (for own-provision access without inject). */
const providerBySlot = new Map<string, {
  readonly fiber: Instance.Instance
  /** True when provide ran under an isolate shadow for this name. */
  readonly isolated: boolean
}>()

export const slotKey = (realm: string | symbol, name: string): string => `${String(realm)}:${name}`

export const resolveInject = (inject: CordisInject | undefined): Record<string, unknown> => {
  if (inject === undefined) {
    return Object.create(null)
  }
  if (Array.isArray(inject)) {
    const result: Record<string, unknown> = Object.create(null)
    for (const name of inject) {
      result[name] = null
    }
    return result
  }
  const result: Record<string, unknown> = Object.create(null)
  const record = inject as Record<string, unknown>
  for (const name of Object.keys(record)) {
    result[name] = record[name] ?? null
  }
  return result
}

export const markRootFiber = (fiber: Instance.Instance): void => {
  metaByFiber.set(fiber, { isRoot: true, inject: Object.create(null) })
}

export const setFiberInject = (
  fiber: Instance.Instance,
  inject: CordisInject | undefined,
  parent: Instance.Instance
): void => {
  metaByFiber.set(fiber, {
    isRoot: false,
    inject: resolveInject(inject),
    parent
  })
}

export const getFiberInjectMeta = (fiber: Instance.Instance): FiberInjectMeta | undefined => metaByFiber.get(fiber)

/**
 * Cordis locate: name admitted by this fiber or an ancestor's `inject`.
 * Root ends the walk without admitting (access uses own provisions instead).
 */
export const admitsInject = (fiber: Instance.Instance, name: string): boolean => {
  let current: Instance.Instance | undefined = fiber
  while (current !== undefined) {
    const meta = metaByFiber.get(current)
    if (meta === undefined || meta.isRoot) {
      return false
    }
    if (Object.hasOwn(meta.inject, name)) {
      return true
    }
    current = meta.parent
  }
  return false
}

/**
 * Nearest fiber.inject[name] config (Cordis locate → fiber.inject).
 * `null` / missing → undefined (declared name-only).
 */
export const nearestInjectConfig = (
  fiber: Instance.Instance,
  name: string
): unknown => {
  let current: Instance.Instance | undefined = fiber
  while (current !== undefined) {
    const meta = metaByFiber.get(current)
    if (meta === undefined || meta.isRoot) {
      return undefined
    }
    if (Object.hasOwn(meta.inject, name)) {
      const value = meta.inject[name]
      return value == null ? undefined : value
    }
    current = meta.parent
  }
  return undefined
}

export const recordProvider = (
  realm: string | symbol,
  name: string,
  fiber: Instance.Instance,
  isolated = false
): void => {
  providerBySlot.set(slotKey(realm, name), { fiber, isolated })
}

export const clearProvider = (realm: string | symbol, name: string): void => {
  providerBySlot.delete(slotKey(realm, name))
}

export const providerRecord = (
  realm: string | symbol,
  name: string
): { readonly fiber: Instance.Instance; readonly isolated: boolean } | undefined =>
  providerBySlot.get(slotKey(realm, name))

export const providerFiber = (
  realm: string | symbol,
  name: string
): Instance.Instance | undefined => providerBySlot.get(slotKey(realm, name))?.fiber

/** True when `ancestor` is `fiber` or a parent along the inject meta chain. */
export const isFiberAncestor = (
  fiber: Instance.Instance,
  ancestor: Instance.Instance
): boolean => {
  let current: Instance.Instance | undefined = fiber
  while (current !== undefined) {
    if (current === ancestor) {
      return true
    }
    current = metaByFiber.get(current)?.parent
  }
  return false
}
