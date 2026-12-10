import { Context, identity } from "effect"

/** Adapts the current binding value for a readiness check at the consuming site. */
export const CheckReceiver = Context.Reference<(value: unknown) => unknown>("effect-ts-cordis/Registry/CheckReceiver", {
  defaultValue: () => identity
})
