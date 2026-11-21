import { describe, expect, test } from "bun:test"
import { Effect, Scope } from "effect"
import * as Instance from "../../src/engine/Instance.ts"
import { run } from "../utils/run.ts"

describe("Instance", () => {
  test("create starts Pending and status Effect re-reads the snapshot", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.createInstance({ name: "root" })
      expect(instance.name).toBe("root")
      expect(yield* instance.status).toBe("Pending")

      yield* instance.transition("Loading")
      expect(yield* instance.status).toBe("Loading")
    }))
  })

  test("dispose runs scope finalizers and is idempotent", () => {
    const events: Array<string> = []

    run(Effect.gen(function*() {
      const instance = yield* Instance.createInstance({ name: "root" })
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
      const instance = yield* Instance.createInstance({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Active")
      expect(yield* instance.status).toBe("Active")
    }))
  })

  test("Loading → Failed → Loading recovers", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.createInstance({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Failed")
      expect(yield* instance.status).toBe("Failed")
      yield* instance.transition("Loading")
      expect(yield* instance.status).toBe("Loading")
    }))
  })

  test("Active → Unloading → Pending (deps lost path)", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.createInstance({ name: "bot" })
      yield* instance.transition("Loading")
      yield* instance.transition("Active")
      yield* instance.transition("Unloading")
      yield* instance.transition("Pending")
      expect(yield* instance.status).toBe("Pending")
    }))
  })

  test("illegal jump Pending → Active fails", () => {
    run(Effect.gen(function*() {
      const instance = yield* Instance.createInstance({ name: "bot" })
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
      const instance = yield* Instance.createInstance({ name: "bot" })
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
      const instance = yield* Instance.createInstance({ name: "bot" })
      yield* Instance.dispose(instance)
      const error = yield* Effect.flip(instance.transition("Loading"))
      expect(error).toBeInstanceOf(Instance.IllegalInstanceTransition)
      expect(error.from).toBe("Disposed")
      expect(error.to).toBe("Loading")
      expect(yield* instance.status).toBe("Disposed")
    }))
  })

  test("dispose parent disposes forked child and lists children", () => {
    run(Effect.gen(function*() {
      const parent = yield* Instance.createInstance({ name: "root" })
      const child = yield* Instance.createInstance({ name: "child", parent })
      expect((yield* parent.children).map((c) => c.name)).toEqual(["child"])
      yield* Instance.dispose(parent)
      expect(yield* child.status).toBe("Disposed")
    }))
  })
})
