export { Current } from "./Instance/internal/current.ts"
export {
  type CreateInstanceOptions,
  dispose,
  IllegalInstanceTransition,
  type Instance,
  type InstanceLifecycleEvent,
  InstanceStatus,
  isDisposeRequested,
  isDisposing,
  isHoldRetry,
  make,
  requestDispose,
  setHoldRetry,
  tapStatus
} from "./Instance/internal/lifecycle.ts"
export { use, type UseOptions } from "./Instance/internal/use.ts"
