import { Effect, Exit, Scope } from "effect"
import * as Context from "../../../packages/core/src/bridge/Context.ts"
import type { CordisFiber } from "../../../packages/core/src/bridge/internal/fiberControl.ts"

const rootScopes = new WeakMap<Context.Context, Scope.Closeable>()

export type CompatFiber = CordisFiber
export type CompatContext = Context.Context

export const createRoot = async (): Promise<CompatContext> => {
  const scope = Effect.runSync(Scope.make())
  const root = await Effect.runPromise(Context.make.pipe(Effect.provideService(Scope.Scope, scope)))
  rootScopes.set(root, scope)
  return root
}

export const destroyRoot = async (root: Context.Context): Promise<void> => {
  const scope = rootScopes.get(root)
  if (scope === undefined) {
    await root.fiber.dispose()
    return
  }
  rootScopes.delete(root)
  await Effect.runPromise(Scope.close(scope, Exit.void).pipe(Effect.ignore))
}

export const withRoot = async <A>(fn: (root: CompatContext) => Promise<A>): Promise<A> => {
  const root = await createRoot()
  try {
    return await fn(root)
  } finally {
    await destroyRoot(root)
  }
}
