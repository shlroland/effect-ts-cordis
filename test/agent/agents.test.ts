import { Agents, Llm, Sessions } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"

test("agents send turns to their own sessions and stop work when disposed", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const hostScope = yield* Scope.fork(yield* Effect.scope)
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") }).pipe(Scope.provide(hostScope))
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const sessions = yield* launched.registry.get(Sessions)
    const entered = yield* Deferred.make<void>()
    const provider = yield* LanguageModel.make({
      generateText: ({ prompt }) => {
        const last = prompt.content.at(-1)
        return last?.role === "user" && last.content.some((part) => part.type === "text" && part.text === "wait")
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed([{ type: "text", text: "hello" }])
      },
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(provider))
    const selection = { provider: "test", model: "test-model" }
    const first = yield* agents.create(selection)
    const owner = yield* Scope.fork(yield* Effect.scope)
    const second = yield* agents.create(selection).pipe(Scope.provide(owner))
    expect(yield* agents.list).toEqual([first, second])
    expect(yield* agents.get(first.id)).toBe(first)
    expect(yield* sessions.get(first.id)).toBe(first.session)
    expect(yield* first.send("say hello")).toBe("hello")
    const pending = yield* Effect.forkChild(first.send("wait"))
    yield* Deferred.await(entered)
    expect(yield* second.send("say hello independently")).toBe("hello")

    yield* first.dispose
    expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true)
    expect(yield* agents.get(first.id)).toBeUndefined()
    expect(yield* Effect.flip(first.send("after disposal"))).toMatchObject({ _tag: "AgentError" })
    expect(yield* first.session.history).toEqual([
      { kind: "user", text: "say hello" },
      { kind: "assistant", text: "hello" },
      { kind: "user", text: "wait" },
      { kind: "turn-failed" }
    ])
    expect(yield* agents.list).toEqual([second])
    yield* Scope.close(owner, Exit.void)
    expect(yield* agents.list).toEqual([])

    const third = yield* agents.create(selection)
    yield* Scope.close(hostScope, Exit.void)
    expect(yield* agents.list).toEqual([])
    expect(yield* Effect.flip(third.send("after host shutdown"))).toMatchObject({ _tag: "AgentError" })
  })))
})
