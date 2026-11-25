/**
 * Cordis-shaped test harness over the S6 bridge (compat C0/C1).
 *
 * Context is already a Proxy whose `set` rejects reserved keys — so we wrap
 * another Proxy for `use` / re-wrapping `isolate`·`intercept`·`extend`.
 */
import { Effect, Exit, Scope } from "effect"
import * as Context from "../../../src/bridge/Context.ts"
import type { FiberState } from "../../../src/bridge/FiberState.ts"
import type { ExtendMeta } from "../../../src/bridge/internal/core/types.ts"
import { asCordisFiber } from "../../../src/bridge/internal/fiberControl.ts"
import { clearFiberClosing, markFiberClosing } from "../../../src/bridge/internal/fiberInject.ts"
import type * as EngineContext from "../../../src/engine/EngineContext.ts"
import * as Instance from "../../../src/engine/Instance.ts"
import * as Registry from "../../../src/engine/Registry.ts"

const rootScopes = new WeakMap<object, Scope.Closeable>()

export type CompatFiber = Instance.Instance & {
  dispose: () => Promise<void>
  readonly state: FiberState
  readonly inertia: Promise<void> | undefined
  await: () => Promise<CompatFiber>
  update: (config?: unknown, noSave?: boolean) => void | PromiseLike<unknown>
  restart: () => Promise<CompatFiber>
}

export type CompatContext = Context.Context & {
  use: (...args: Parameters<Context.Context["plugin"]>) => Promise<CompatFiber>
  inject: (...args: Parameters<Context.Context["inject"]>) => Promise<CompatFiber>
  fiber: CompatFiber
  isolate: (name: string, label?: string | symbol) => CompatContext
  intercept: (name: string, config: EngineContext.InterceptFragment) => CompatContext
  extend: (meta?: ExtendMeta) => CompatContext
}

const attachDispose = (fiber: Instance.Instance): CompatFiber => {
  const existing = (fiber as CompatFiber).dispose
  if (typeof existing === "function") {
    return asCordisFiber(fiber) as CompatFiber
  }
  Object.defineProperty(fiber, "dispose", {
    configurable: true,
    value: () => {
      markFiberClosing(fiber)
      const ctx = (fiber as Instance.Instance & { ctx?: Context.Context }).ctx
      const disposeEffect = ctx?.registry !== undefined
        ? Instance.dispose(fiber).pipe(
          Effect.provideService(Registry.Registry, ctx.registry)
        )
        : Instance.dispose(fiber)
      return Effect.runPromise(disposeEffect).finally(() => clearFiberClosing(fiber))
    }
  })
  return asCordisFiber(fiber) as CompatFiber
}

/** Install Cordis `use` + re-wrap isolate/intercept/extend derivatives. */
export const asCompat = (ctx: Context.Context): CompatContext => {
  attachDispose(ctx.fiber)

  const wrapMount = (mount: Instance.Instance) =>
    Effect.runPromise(mount.children).then((children) => {
      // Cordis `use` returns the plugin fiber (effects live on the child node).
      const fiber = children.length > 0 ? children[0]! : mount
      return attachDispose(fiber)
    })

  const use = (...args: Parameters<Context.Context["plugin"]>) => ctx.plugin(...args).then(wrapMount)

  const inject = (...args: Parameters<Context.Context["inject"]>) => ctx.inject(...args).then(wrapMount)

  const isolate = (name: string, label?: string | symbol) => asCompat(ctx.isolate(name, label))
  const intercept = (name: string, config: EngineContext.InterceptFragment) => asCompat(ctx.intercept(name, config))
  const extend = (meta?: ExtendMeta) => asCompat(ctx.extend(meta))

  return new Proxy(ctx, {
    get(target, prop, _receiver) {
      if (prop === "use") {
        return use
      }
      if (prop === "inject") {
        return inject
      }
      if (prop === "isolate") {
        return isolate
      }
      if (prop === "intercept") {
        return intercept
      }
      if (prop === "extend") {
        return extend
      }
      // Inner Context Proxy already binds methods; do not `.bind` again —
      // that would unwrap getTraceable callable Proxies and break use-site ctx.
      return Reflect.get(target, prop, target)
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target)
    },
    has(target, prop) {
      return prop === "use"
        || prop === "inject"
        || prop === "isolate"
        || prop === "intercept"
        || prop === "extend"
        || Reflect.has(target, prop)
    }
  }) as CompatContext
}

/** Build a live Cordis-shaped root; pair with {@link destroyRoot} or {@link withRoot}. */
export const createRoot = async (): Promise<CompatContext> => {
  const scope = Effect.runSync(Scope.make())
  const root = await Effect.runPromise(
    Context.make.pipe(Effect.provideService(Scope.Scope, scope))
  )
  const compat = asCompat(root)
  // Cordis `fiber.ctx` on root — dispose can reach Registry for L-Unload wait.
  Object.defineProperty(root.fiber, "ctx", {
    configurable: true,
    enumerable: false,
    writable: true,
    value: compat
  })
  rootScopes.set(compat, scope)
  rootScopes.set(root, scope)
  return compat
}

/** Close the test-owned Scope (runs App.launch finalizers → root dispose). */
export const destroyRoot = async (root: Context.Context): Promise<void> => {
  const scope = rootScopes.get(root)
  if (scope === undefined) {
    await Effect.runPromise(Instance.dispose(root.fiber))
    return
  }
  rootScopes.delete(root)
  await Effect.runPromise(Scope.close(scope, Exit.void).pipe(Effect.ignore))
}

/** Run `fn` with a fresh root; always tears down. */
export const withRoot = async <A>(fn: (root: CompatContext) => Promise<A>): Promise<A> => {
  const root = await createRoot()
  try {
    return await fn(root)
  } finally {
    await destroyRoot(root)
  }
}
