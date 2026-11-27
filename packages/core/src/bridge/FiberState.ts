/**
 * Cordis `FiberState` — numeric enum for compat specs / `fiber.state`.
 * L1 keeps PascalCase {@link InstanceStatus}; facade maps at the bridge.
 */
export const FiberState = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5
} as const

export type FiberState = (typeof FiberState)[keyof typeof FiberState]

/** Map L1 Instance status string → Cordis FiberState. */
export const fromInstanceStatus = (
  status: string
): FiberState => {
  switch (status) {
    case "Pending":
      return FiberState.PENDING
    case "Loading":
      return FiberState.LOADING
    case "Active":
      return FiberState.ACTIVE
    case "Failed":
      return FiberState.FAILED
    case "Disposed":
      return FiberState.DISPOSED
    case "Unloading":
      return FiberState.UNLOADING
    default:
      return FiberState.PENDING
  }
}
