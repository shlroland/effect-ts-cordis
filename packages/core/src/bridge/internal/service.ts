import { Effect, Option, Predicate } from "effect"
import * as MountSettings from "../../engine/MountSettings.ts"
import * as Plugin from "../../engine/Plugin.ts"
import { locateFiberCtx } from "./contextShadow.ts"
import { admittingFiber, realmForContext } from "./core/realm.ts"
import { type Context, contextIntercept } from "./core/types.ts"
import { getFiberInjectMeta } from "./fiberInject.ts"

/** Cordis-aligned symbol keys. */
export const symbols = {
  init: Symbol.for("cordis.init"),
  check: Symbol.for("cordis.check"),
  config: Symbol.for("cordis.config"),
  invoke: Symbol.for("cordis.invoke"),
  extend: Symbol.for("cordis.extend"),
  tracker: Symbol.for("cordis.tracker"),
  shadow: Symbol.for("cordis.shadow"),
  receiver: Symbol.for("cordis.receiver"),
  caller: Symbol.for("cordis.caller"),
  original: Symbol.for("cordis.original"),
  decorator: Symbol.for("cordis.decorator"),
  initHooks: Symbol.for("cordis.initHooks"),
  resolveConfig: Symbol.for("cordis.resolveConfig"),
  mergeIntercept: Symbol.for("cordis.mergeIntercept"),
  resolveIntercept: Symbol.for("cordis.resolveIntercept")
} as const

type ServiceConstructor = {
  readonly provide?: string
}

/** Cordis `joinPrototype`: fold `proto1` keys onto a chain ending at `proto2`. */
export const joinPrototype = (proto1: object, proto2: object): object => {
  if (proto1 === Object.prototype) {
    return proto2
  }
  const result = Object.create(joinPrototype(Object.getPrototypeOf(proto1), proto2))
  for (const key of Reflect.ownKeys(proto1)) {
    Object.defineProperty(result, key, Object.getOwnPropertyDescriptor(proto1, key)!)
  }
  return result
}

/**
 * Cordis-shaped callable shell (P1).
 * Calling the function routes to `[Service.invoke]` on the prototype chain.
 */
export const createCallable = (name: string, proto: object) => {
  const self = function(this: unknown, ...args: Array<any>) {
    // Prefer getTraceable proxy (`symbols.tracker`) so `this.ctx` is use-site;
    // callable Proxies are typeof "function", not "object".
    const receiver = this != null
        && (typeof this === "object" || typeof this === "function")
        && (this as any)[symbols.tracker] !== undefined
      ? this
      : self
    const invoke = (receiver as any)[symbols.invoke] ?? (self as any)[symbols.invoke]
    if (!Predicate.isFunction(invoke)) {
      throw new TypeError(`${name} is not a function`)
    }
    return invoke.apply(receiver, args)
  }
  Object.defineProperty(self, "name", { value: name, configurable: true })
  return Object.setPrototypeOf(self, proto)
}

// Subclass fields are initialized after super() publishes the service.
function checkService(this: Record<symbol, (() => boolean) | undefined>): boolean {
  const check = this[symbols.check]
  return check === undefined || check.call(this)
}

/** Cordis Service tracker: `associate` enables `ctx.foo.bar` → `ctx['foo.bar']`. */
const attachTracker = (target: object, name: string) => {
  Object.defineProperty(target, symbols.tracker, {
    value: { property: "ctx", associate: name },
    configurable: true
  })
}

/**
 * Cordis-shaped Service base.
 * `super(ctx, name?)` publishes the service and its readiness hook.
 * When the instance implements `[Service.invoke]`, constructor returns a callable
 * so `ctx.logger(...)` works (P1). `[Service.tracker]` enables getTraceable ctx rebind.
 */
export abstract class Service {
  static readonly init: typeof symbols.init = symbols.init
  static readonly check: typeof symbols.check = symbols.check
  static readonly config: typeof symbols.config = symbols.config
  static readonly invoke: typeof symbols.invoke = symbols.invoke
  static readonly extend: typeof symbols.extend = symbols.extend
  static readonly tracker: typeof symbols.tracker = symbols.tracker
  static readonly resolveConfig: typeof symbols.resolveConfig = symbols.resolveConfig
  static readonly mergeIntercept: typeof symbols.mergeIntercept = symbols.mergeIntercept
  static readonly resolveIntercept: typeof symbols.resolveIntercept = symbols.resolveIntercept

  /** Set by subclasses as the default provide name when ctor omits `name`. */
  static readonly provide?: string

  declare name: string
  declare protected ctx: Context

  constructor(ctx: Context, name?: string) {
    const resolved = name ?? (this.constructor as ServiceConstructor).provide
    if (resolved === undefined || resolved === "") {
      throw new Error("Service name required (pass name or set static provide)")
    }

    if (Predicate.isFunction((this as any)[symbols.invoke])) {
      const self: any = createCallable(
        resolved,
        joinPrototype(Object.getPrototypeOf(this), Function.prototype)
      )
      self.ctx = ctx
      attachTracker(self, resolved)
      // Function#name is readonly — match Cordis defineProperty for callables.
      Object.defineProperty(self, "name", { value: resolved, configurable: true })
      ctx.reflect.provide(resolved, self, checkService)
      return self
    }

    this.ctx = ctx
    this.name = resolved
    attachTracker(this, resolved)
    ctx.reflect.provide(resolved, this, checkService)
  }

  /** Cordis `Symbol.hasInstance` so callable shells still match the class. */
  static [Symbol.hasInstance](instance: any): boolean {
    if (instance == null) {
      return false
    }
    let constructor: any = instance.constructor
    while (constructor) {
      constructor = constructor.prototype?.constructor
      if (constructor === this) {
        return true
      }
      constructor &&= Object.getPrototypeOf(constructor)
    }
    return false
  }
}

/** Assigned on prototype so subclasses can declare `[Service.invoke]` without TS symbol merge. */
Object.defineProperty(Service.prototype, symbols.extend, {
  configurable: true,
  value(this: Service, props: Record<string, any> = {}): Service {
    const self = Predicate.isFunction((this as any)[symbols.invoke])
      ? createCallable(this.name, this)
      : Object.create(this)
    return Object.assign(self, props)
  }
})

Object.defineProperty(Service.prototype, symbols.mergeIntercept, {
  configurable: true,
  value(...values: Array<Record<string, unknown>>) {
    return { ...Object.assign(Object.create(null), ...values) }
  }
})

// Context.intercept is visible in both the native mount snapshot and the Loader's
// prototype chain. Keep its exact position there without applying a fragment twice.
const mirrored = new WeakMap<object, MountSettings.InterceptFragment>()

export const interceptLayer = (ctx: Context, name: string, settings: MountSettings.MountSettings) => {
  const fragment = MountSettings.interceptFragments(settings, name).at(-1)!
  const layer = Object.create(ctx[contextIntercept], {
    [name]: { value: fragment, configurable: true, enumerable: true, writable: true }
  })
  mirrored.set(layer, fragment)
  return layer
}

/**
 * Cordis `Service.resolveIntercept`: inject config (nearest admitting fiber) then
 * context intercept fragments (outer → inner). Own provisions / isolate boundaries
 * drop inject config.
 */
Object.defineProperty(Service.prototype, symbols.resolveIntercept, {
  configurable: true,
  value(this: Service) {
    const name = this.name
    const useCtx = this.ctx
    // Traceable methods carry the caller's definition site explicitly.
    const caller = (this as any)[symbols.caller] as Context | undefined
    const locateCtx = caller ?? locateFiberCtx(useCtx)
    const fragments: Array<Record<string, unknown>> = []

    const realm = realmForContext(useCtx, name)
    const owner = Effect.runSync(useCtx.serviceRegistry.ownerOf(Plugin.service(name)(), realm))
    const admitted = admittingFiber(locateCtx, name)
    if (admitted !== undefined && Option.getOrUndefined(owner)?.id !== admitted.id) {
      const injected = getFiberInjectMeta(admitted)?.inject[name]
      if (injected != null && Predicate.isObject(injected)) {
        fragments.push(injected as Record<string, unknown>)
      }
    }

    const native = new Set(MountSettings.interceptFragments(useCtx.mountSettings, name))
    const entryFragments: Array<Record<string, unknown>> = []
    let layers: Record<string, unknown> | null = useCtx[contextIntercept]
    while (layers !== null) {
      if (Object.hasOwn(layers, name)) {
        const fragment = layers[name]
        const original = mirrored.get(layers)
        if ((original === undefined || native.delete(original)) && Predicate.isObject(fragment)) {
          entryFragments.unshift(fragment)
        }
      }
      layers = Object.getPrototypeOf(layers)
    }
    for (const fragment of native) fragments.push({ ...fragment })
    fragments.push(...entryFragments)

    const merge = (this as any)[symbols.mergeIntercept]
      ?? (Service.prototype as any)[symbols.mergeIntercept]
    return merge.apply(this, fragments)
  }
})
