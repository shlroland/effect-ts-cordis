import { Effect, Stream } from "effect"
import * as Events from "../../engine/Events.ts"
import type * as Instance from "../../engine/Instance.ts"
import { tapStatusGroup } from "../../engine/Instance/internal/lifecycle.ts"
import { fromInstanceStatus } from "../FiberState.ts"

export const getCordisUid = (fiber: Instance.Instance): number | null => {
  if (!Object.hasOwn(fiber, "uid")) return fiber.id
  const uid: unknown = Reflect.get(fiber, "uid")
  return typeof uid === "number" ? uid : null
}

const setCordisUid = (fiber: Instance.Instance, uid: number | null): void => {
  Object.defineProperty(fiber, "uid", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: uid
  })
}

type StatusListener = (fiber: Instance.Instance, oldState: number, active: boolean) => void

const syncStatusListeners = new WeakMap<Events.Events, Array<StatusListener>>()

/**
 * `internal/status` listeners run as plain calls. `Effect.runSync` here would
 * resume other fibers in the middle of a status change.
 */
export const addSyncStatusListener = (
  events: Events.Events,
  listener: StatusListener,
  prepend = false
): () => void => {
  const list = syncStatusListeners.get(events) ?? []
  if (prepend) list.unshift(listener)
  else list.push(listener)
  syncStatusListeners.set(events, list)
  return () => {
    const current = syncStatusListeners.get(events)
    if (current === undefined) return
    const next = current.filter((entry) => entry !== listener)
    if (next.length === 0) syncStatusListeners.delete(events)
    else syncStatusListeners.set(events, next)
  }
}

/**
 * Cordis `internal/status` is synchronous: a listener may dispose a sibling
 * before that sibling's body runs. The lifecycle stream stays for `internal/plugin`.
 */
export const bindCordisStatus = (fiber: Instance.Instance, events: Events.Events): void => {
  tapStatusGroup(fiber, {
    snapshot(from, to) {
      if (to === "Disposed") setCordisUid(fiber, null)
      const oldState = fromInstanceStatus(from)
      const listeners = syncStatusListeners.get(events) ?? []
      return listeners.map((listener) => () => listener(fiber, oldState, to === "Active"))
    }
  })
}

interface CordisLifecycleEvents {
  readonly "internal/plugin": Events.EventSpec<Instance.Instance, never>
}

/**
 * Subscribe to L1 `instance.lifecycle` and map to Cordis `internal/plugin`.
 * Safe to attach after the fact: PubSub replay catches `Created` + recent status.
 */
export const attachCordisLifecycle = (
  fiber: Instance.Instance,
  events: Events.Events
): Effect.Effect<void> => {
  const lifecycle = Events.typed<CordisLifecycleEvents>(events)
  return fiber.lifecycle.pipe(
    Stream.runForEach((event) => {
      switch (event._tag) {
        case "Created": {
          setCordisUid(fiber, fiber.id)
          return lifecycle.emit("internal/plugin", fiber)
        }
        case "StatusChanged": {
          if (event.to === "Disposed") {
            setCordisUid(fiber, null)
            return lifecycle.emit("internal/plugin", fiber)
          }
          return Effect.void
        }
      }
    })
  )
}
