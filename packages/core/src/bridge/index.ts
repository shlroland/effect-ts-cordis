export { FiberState, fromInstanceStatus } from "./FiberState.ts"
export type { CordisComponent } from "./internal/pluginEntry.ts"
import { Effect, Exit, Scope } from "effect"
import { assemble } from "./internal/core/assemble.ts"
import { from, is, make } from "./internal/core/bootstrap.ts"
import { type Context as ContextShape, contextIntercept, contextIsolate, contextRoot } from "./internal/core/types.ts"
import { eventFilter } from "./internal/utils.ts"

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- The constructor returns the assembled Context.
export interface Context extends ContextShape {}
export class Context {
  static readonly make = make
  static readonly from = from
  static readonly assemble = assemble
  static readonly is = is
  static readonly root = contextRoot
  static readonly isolate = contextIsolate
  static readonly intercept = contextIntercept
  static readonly filter = eventFilter

  constructor() {
    const scope = Effect.runSync(Scope.make())
    try {
      const ctx = Effect.runSync(make.pipe(Effect.provideService(Scope.Scope, scope)))
      const dispose = ctx.fiber.dispose
      let closing: Promise<void> | undefined
      Object.defineProperty(ctx.fiber, "dispose", {
        value: () => closing ??= dispose().finally(() => Effect.runPromise(Scope.close(scope, Exit.void)))
      })
      return ctx
    } catch (error) {
      Effect.runSync(Scope.close(scope, Exit.void))
      throw error
    }
  }
}
export { type CordisEntry, type CordisFiber, ValidationError } from "./internal/fiberControl.ts"
export { Inject } from "./internal/fiberInject.ts"
export { Service, symbols as ServiceSymbols } from "./internal/service.ts"
export { composeError } from "./internal/utils.ts"
