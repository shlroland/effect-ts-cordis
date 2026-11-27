import { Effect, Stream } from "effect"
import type * as Events from "../../engine/Events.ts"
import type * as Instance from "../../engine/Instance.ts"
import { fromInstanceStatus } from "../FiberState.ts"
import { cordisArgs } from "./utils.ts"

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
          setCordisUid(fiber, fiber.id)
          return events.emit("internal/plugin" as any, fiber)
        }
        case "StatusChanged": {
          return Effect.gen(function*() {
            if (event.to === "Disposed") {
              setCordisUid(fiber, null)
              yield* events.emit("internal/plugin" as any, fiber)
            }
            // Cordis `internal/status(fiber, oldState)` — oldState is FiberState.
            yield* events.emit(
              "internal/status" as any,
              cordisArgs([fiber, fromInstanceStatus(event.from)])
            )
          })
        }
      }
    })
  )
