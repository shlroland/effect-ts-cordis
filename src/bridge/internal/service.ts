import { Effect, Predicate, Scope } from "effect"
import type { Context } from "./core/types.ts"

/** Cordis-aligned symbol keys. */
export const symbols = {
  init: Symbol.for("cordis.init"),
  check: Symbol.for("cordis.check"),
  config: Symbol.for("cordis.config"),
  invoke: Symbol.for("cordis.invoke"),
  extend: Symbol.for("cordis.extend"),
  tracker: Symbol.for("cordis.tracker"),
  shadow: Symbol.for("cordis.shadow"),
  original: Symbol.for("cordis.original"),
  effect: Symbol.for("cordis.effect"),
  resolveConfig: Symbol.for("cordis.resolveConfig")
} as const

/** Cordis `fiber.getEffects()` entry. */
export type EffectMeta = {
  readonly label: string
  readonly children: Array<EffectMeta>
}

const defaultTracker = { property: "ctx" } as const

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

const attachTracker = (target: object) => {
  Object.defineProperty(target, symbols.tracker, {
    value: defaultTracker,
    configurable: true
  })
}

/**
 * Cordis-shaped Service base.
 * `super(ctx, name?)` → `ctx.provide(name, self)`.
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
      attachTracker(self)
      // Function#name is readonly — match Cordis defineProperty for callables.
      Object.defineProperty(self, "name", { value: resolved, configurable: true })
      const dispose = ctx.provide(resolved, self)
      Effect.runSync(
        Scope.addFinalizer(
          ctx.fiber.scope,
          Effect.sync(dispose)
        )
      )
      return self
    }

    this.ctx = ctx
    this.name = resolved
    attachTracker(this)
    const dispose = ctx.provide(resolved, this)
    Effect.runSync(
      Scope.addFinalizer(
        ctx.fiber.scope,
        Effect.sync(dispose)
      )
    )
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
