/**
 * Cordis `fiber.inject` admission — bridge-only metadata on Instance.
 * Root fibers are unchecked; plugin fibers admit names in `inject` (walk parents).
 */
import type * as Instance from "../../engine/Instance.ts"
import type { CordisInject } from "./pluginEntry.ts"
import { withProps } from "./utils.ts"

const decoratorSymbol = Symbol.for("cordis.decorator")
const initHooksSymbol = Symbol.for("cordis.initHooks")
const trackerSymbol = Symbol.for("cordis.tracker")

export type FiberInjectMeta = {
  /** Root / launch fiber — Proxy get is unrestricted (Cordis `!fiber.runtime`). */
  readonly isRoot: boolean
  /** Declared inject map (keys = service names; values = optional intercept config). */
  readonly inject: Readonly<Record<string, unknown>>
  /** Mounting Context's fiber (Cordis `fiber.parent.fiber`). */
  readonly parent?: Instance.Instance
}

const metaByFiber = new WeakMap<Instance.Instance, FiberInjectMeta>()

type MethodTarget = ((this: object, ...args: Array<unknown>) => unknown) & {
  [decoratorSymbol]?: { inject?: Record<string, unknown> }
}

const injectClass = (name: string, config?: unknown) =>
(
  value: (Function & { readonly inject?: CordisInject }) | MethodTarget,
  decorator: ClassDecoratorContext | ClassMethodDecoratorContext
): void => {
  if (decorator.kind === "method") {
    const method = value as MethodTarget
    const meta = method[decoratorSymbol] ??= {}
    const inject = meta.inject ??= Object.create(null) as Record<string, unknown>
    inject[name] = config
    decorator.addInitializer(function(this: unknown) {
      const self = this as {
        [trackerSymbol]?: { readonly property?: string }
        [initHooksSymbol]?: Array<() => void>
        readonly ctx: { inject: (inject: Record<string, unknown>, apply: (ctx: object) => unknown) => unknown }
      }
      const property = self[trackerSymbol]?.property
      const hooks = (self[initHooksSymbol] ??= [])
      hooks.push(() => {
        self.ctx.inject(
          inject,
          (injected) =>
            method.call(
              property === undefined ? self : withProps(self, { [property]: injected })
            )
        )
      })
    })
    return
  }
  if (decorator.kind !== "class") {
    throw new Error("@Inject() can only be used on class or class methods")
  }
  const component = value as Function & { readonly inject?: CordisInject }
  const inject = resolveInject(component.inject)
  inject[name] = config ?? null
  Object.defineProperty(component, "inject", { configurable: true, writable: true, value: inject })
}

export const resolveInject = (
  inject: CordisInject | null | undefined,
  result: Record<string, unknown> = Object.create(null)
): Record<string, unknown> => {
  if (inject == null) return result
  if (Array.isArray(inject)) {
    for (const name of inject) {
      result[name] = null
    }
    return result
  }
  const record = inject as Record<string, unknown>
  for (const name of Object.keys(record)) {
    result[name] = record[name] ?? null
  }
  return result
}

export const Inject = Object.assign(injectClass, { resolve: resolveInject })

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

/** True when `ancestor` is `fiber` or a parent along the inject meta chain. */
export const isFiberAncestor = (
  fiber: Instance.Instance,
  ancestor: Instance.Instance["id"]
): boolean => {
  let current: Instance.Instance | undefined = fiber
  while (current !== undefined) {
    if (current.id === ancestor) {
      return true
    }
    current = metaByFiber.get(current)?.parent
  }
  return false
}
