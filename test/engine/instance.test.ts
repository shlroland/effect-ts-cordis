import { describe, expect, test } from "bun:test"
import { Effect, Ref, Scope } from "effect"
import { createInstance, dispose } from "../../src/engine/instance.ts"

describe("Instance", () => {
  test("dispose runs scope finalizers", () => {
    const events: Array<string> = []

    Effect.runSync(
      Effect.gen(function*() {
        const instance = yield* createInstance({ name: "root" })
        expect(instance.name).toBe("root")
        expect(yield* Ref.get(instance.status)).toBe("active")

        yield* Scope.addFinalizer(
          instance.scope,
          Effect.sync(() => {
            events.push("cleanup")
          })
        )
        yield* dispose(instance)

        expect(yield* Ref.get(instance.status)).toBe("disposed")
        yield* dispose(instance)
      })
    )

    expect(events).toEqual(["cleanup"])
  })
})
