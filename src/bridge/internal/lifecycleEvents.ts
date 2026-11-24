import { Effect, Stream } from "effect"
import type * as Events from "../../engine/Events.ts"
import type * as Instance from "../../engine/Instance.ts"
import { cordisArgs } from "./utils.ts"

/** Cordis `fiber.uid` — lives only on the facade, not on L1 Instance. */
const uidByFiber = new WeakMap<Instance.Instance, number | null>()

export const getCordisUid = (fiber: Instance.Instance): number | null => {
  if (uidByFiber.has(fiber)) {
    return uidByFiber.get(fiber)!
  }
  return fiber.id as unknown as number
}

const setCordisUid = (fiber: Instance.Instance, uid: number | null): void => {
  uidByFiber.set(fiber, uid)
  Object.defineProperty(fiber, "uid", {
    configurable: true,
    enumerable: true,
    get: () => uidByFiber.get(fiber) ?? null,
    set: (value: number | null) => {
      uidByFiber.set(fiber, value)
    }
  })
}

/**
 * Subscribe to L1 `instance.lifecycle` and map to Cordis `internal/*` emits.
 * Safe to attach after the fact: PubSub replay catches `Created` + recent status.
 */
export const attachCordisLifecycle = (
  fiber: Instance.Instance,
  events: Events.Events
): Effect.Effect<void> =>
  fiber.lifecycle.pipe(
    Stream.runForEach((event) => {
      switch (event._tag) {
        case "Created": {
          setCordisUid(fiber, fiber.id as unknown as number)
          return events.emit("internal/plugin" as any, fiber)
        }
        case "StatusChanged": {
          return Effect.gen(function*() {
            if (event.to === "Disposed") {
              setCordisUid(fiber, null)
              yield* events.emit("internal/plugin" as any, fiber)
            }
            yield* events.emit("internal/status" as any, cordisArgs(fiber, event.from))
          })
        }
      }
    })
  )
