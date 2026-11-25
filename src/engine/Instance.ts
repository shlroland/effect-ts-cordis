export { Current } from "./Instance/internal/current.ts"
export {
  type CreateInstanceOptions,
  dispose,
  IllegalInstanceTransition,
  type Instance,
  type InstanceLifecycleEvent,
  InstanceStatus,
  isDisposing,
  isHoldRetry,
  make,
  setHoldRetry
} from "./Instance/internal/lifecycle.ts"
export { use, type UseOptions } from "./Instance/internal/use.ts"
