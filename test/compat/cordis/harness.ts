/**
 * Cordis-shaped test harness over the S6 bridge (compat C0).
 */
import { Effect, Exit, Scope } from "effect"
import * as Context from "../../../src/bridge/Context.ts"
import * as Instance from "../../../src/engine/Instance.ts"

const rootScopes = new WeakMap<object, Scope.Closeable>()

export type CompatFiber = Instance.Instance & {
  dispose: () => Promise<void>
}

export type CompatContext = Context.Context & {
  use: (...args: Parameters<Context.Context["plugin"]>) => Promise<CompatFiber>
  fiber: CompatFiber
}

const attachDispose = (fiber: Instance.Instance): CompatFiber => {
  const existing = (fiber as CompatFiber).dispose
  if (typeof existing === "function") {
    return fiber as CompatFiber
  }
  Object.defineProperty(fiber, "dispose", {
    configurable: true,
    value: () => Effect.runPromise(Instance.dispose(fiber))
  })
  return fiber as CompatFiber
}

const installUse = (root: Context.Context): CompatContext => {
  attachDispose(root.fiber)
  const compat = root as CompatContext
  compat.use = (...args: Parameters<Context.Context["plugin"]>) =>
    root.plugin(...args).then(async (mount) => {
      const children = await Effect.runPromise(mount.children)
      // Cordis `use` returns the plugin fiber (effects live on the child node).
      const fiber = children.length > 0 ? children[0]! : mount
      return attachDispose(fiber)
    })
  return compat
}

/** Build a live Cordis-shaped root; pair with {@link destroyRoot} or {@link withRoot}. */
export const createRoot = async (): Promise<CompatContext> => {
  const scope = Effect.runSync(Scope.make())
  const root = await Effect.runPromise(
    Context.make.pipe(Effect.provideService(Scope.Scope, scope))
  )
  const compat = installUse(root)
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
