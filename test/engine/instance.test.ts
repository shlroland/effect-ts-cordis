import { describe, expect, test } from "bun:test"
import { Effect, Option, Ref, Scope, Stream } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import { run } from "../utils/run.ts"

describe("Instance", () => {
  test("lifecycle broadcasts Created and StatusChanged", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "root" })
      const events = yield* Ref.make<Array<Instance.InstanceLifecycleEvent>>([])

      yield* Effect.forkChild(
        instance.lifecycle.pipe(
          Stream.take(3),
          Stream.runForEach((event) => Ref.update(events, (xs) => [...xs, event]))
        )
      )

      yield* instance.transition("Loading")
      yield* instance.transition("Active")
      yield* Effect.sleep("10 millis")

      expect(yield* Ref.get(events)).toEqual([
        { _tag: "Created" },
        { _tag: "StatusChanged", from: "Pending", to: "Loading" },
        { _tag: "StatusChanged", from: "Loading", to: "Active" }
      ])
    })))
  })

  test("create starts Pending and status Effect re-reads the snapshot", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "root" })
      expect(instance.name).toBe("root")
      expect(yield* instance.status).toBe("Pending")

      yield* instance.transition("Loading")
      expect(yield* instance.status).toBe("Loading")
    }))
  })

  test("dispose runs scope finalizers and is idempotent", () => {
    const events: Array<string> = []

    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "root" })
      expect(yield* instance.status).toBe("Pending")

      yield* Scope.addFinalizer(
        instance.scope,
        Effect.sync(() => {
          events.push("cleanup")
        })
      )
      yield* Instance.dispose(instance)

      expect(yield* instance.status).toBe("Disposed")
      yield* Instance.dispose(instance)
    }))

    expect(events).toEqual(["cleanup"])
  })

  test("happy path Pending → Loading → Active", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Active")
      expect(yield* instance.status).toBe("Active")
    }))
  })

  test("Loading → Failed → Loading recovers", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Failed")
      expect(yield* instance.status).toBe("Failed")
      yield* instance.transition("Loading")
      expect(yield* instance.status).toBe("Loading")
    }))
  })

  test("Loading → Unloading → Pending when a finished load is already stale", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Unloading")
      yield* instance.transition("Pending")
      expect(yield* instance.status).toBe("Pending")
    }))
  })

  test("Active → Unloading → Pending (deps lost path)", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Active")
      yield* instance.transition("Unloading")
      yield* instance.transition("Pending")
      expect(yield* instance.status).toBe("Pending")
    }))
  })

  test("illegal jump Pending → Active fails", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      const error = yield* Effect.flip(instance.transition("Active"))
      expect(error).toBeInstanceOf(Instance.IllegalInstanceTransition)
      expect(error._tag).toBe("IllegalInstanceTransition")
      expect(error.name).toBe("bot")
      expect(error.from).toBe("Pending")
      expect(error.to).toBe("Active")
      expect(yield* instance.status).toBe("Pending")
    }))
  })

  test("transition to Disposed is illegal; dispose still works", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      const error = yield* Effect.flip(instance.transition("Disposed"))
      expect(error).toBeInstanceOf(Instance.IllegalInstanceTransition)
      expect(error.from).toBe("Pending")
      expect(error.to).toBe("Disposed")

      yield* Instance.dispose(instance)
      expect(yield* instance.status).toBe("Disposed")
    }))
  })

  test("after dispose, further transition fails", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.make({ name: "bot" })
      yield* Instance.dispose(instance)
      const error = yield* Effect.flip(instance.transition("Loading"))
      expect(error).toBeInstanceOf(Instance.IllegalInstanceTransition)
      expect(error.from).toBe("Disposed")
      expect(error.to).toBe("Loading")
      expect(yield* instance.status).toBe("Disposed")
    }))
  })

  test("a parent with synchronous children can be disposed synchronously", () => {
    run(Effect.gen(function*() {
      const parent = yield* Instance.make({ name: "root" })
      const child = yield* Instance.make({ name: "child", parent })
      const sibling = yield* Instance.make({ name: "sibling", parent })
      const stateStreams = [child.states, sibling.states]
      let finalized = false
      yield* Effect.addFinalizer(() =>
        Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => {
          finalized = true
        })))
      ).pipe(Scope.provide(child.scope))
      expect((yield* parent.children).map((c) => c.name)).toEqual(["child", "sibling"])
      yield* Instance.dispose(parent)
      expect(finalized).toBe(true)
      expect(yield* parent.status).toBe("Disposed")
      expect(yield* child.status).toBe("Disposed")
      expect(yield* sibling.status).toBe("Disposed")
      for (const states of stateStreams) {
        const final = Option.getOrThrow(yield* Stream.runHead(states))
        expect(final.status).toBe("Disposed")
      }
    }))
  })
})
