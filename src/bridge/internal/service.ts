import { Effect, Scope } from "effect"
import type { Context } from "./core.ts"

/** Cordis-aligned symbol keys (behavior for invoke/init/check comes in later slices). */
export const symbols = {
  init: Symbol.for("cordis.init"),
  check: Symbol.for("cordis.check"),
  config: Symbol.for("cordis.config"),
  invoke: Symbol.for("cordis.invoke"),
  extend: Symbol.for("cordis.extend"),
  tracker: Symbol.for("cordis.tracker"),
  resolveConfig: Symbol.for("cordis.resolveConfig")
} as const

type ServiceConstructor = {
  readonly provide?: string
}

/**
 * Cordis-shaped Service base (S6.6a).
 * `super(ctx, name?)` → `ctx.provide(name, this)`.
 * Plugin construction also hooks `provide` onto activeScope; this fiber.scope
 * finalizer covers standalone `new Service(ctx)` (idempotent if already unloaded).
 * Callable `[Service.invoke]` is S6.6b.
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

    this.ctx = ctx
    this.name = resolved

    const dispose = ctx.provide(resolved, this)
    Effect.runSync(
      Scope.addFinalizer(
        ctx.fiber.scope,
        Effect.sync(dispose)
      )
    )
  }

  /** Derive a shallow extension; does not re-register with `provide`. */
  [symbols.extend](props: Record<string, any>): this {
    return Object.assign(Object.create(this), props)
  }
}
