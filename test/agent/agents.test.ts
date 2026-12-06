import { Agents, Llm, Sessions, withOutput } from "@etsc/agent-runtime"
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
    const queued = yield* first.submit("still pending")
    expect(yield* second.send("say hello independently")).toBe("hello")

    yield* first.dispose
    expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true)
    expect(yield* Effect.flip(queued.await)).toMatchObject({ _tag: "AgentError" })
    expect(yield* first.inbox.list).toEqual([])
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

test("the driver admits queued submissions in order with their own output callbacks", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const calls: Array<string> = []
    const provider = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          const last = prompt.content.at(-1)
          const part = last?.role === "user" ? last.content[0] : undefined
          const text = part?.type === "text" ? part.text : ""
          calls.push(text)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return [{ type: "text", text }]
        }),
      streamText: ({ prompt }) =>
        Stream.unwrap(Effect.sync(() => {
          const last = prompt.content.at(-1)
          const part = last?.role === "user" ? last.content[0] : undefined
          const text = part?.type === "text" ? part.text : ""
          calls.push(text)
          return Stream.make({ type: "text-delta", id: "reply", delta: text })
        }))
    })
    yield* llm.registerProvider("test", () => Effect.succeed(provider))
    const agent = yield* agents.create({ provider: "test", model: "test-model" })
    const first = yield* agent.submit("first")
    yield* Deferred.await(entered)
    const secondOutput: Array<string> = []
    const thirdOutput: Array<string> = []
    const second = yield* agent.submit("second").pipe(withOutput(({ text }) => {
      secondOutput.push(text)
    }))
    const withdrawn = yield* agent.submit("withdrawn")
    const third = yield* agent.submit("third").pipe(withOutput(({ text }) => {
      thirdOutput.push(text)
    }))
    const abandoned = yield* Effect.forkChild(agent.send("abandoned"), { startImmediately: true })
    expect((yield* agent.inbox.list).at(-1)?.text).toBe("abandoned")
    yield* Fiber.interrupt(abandoned)
    expect((yield* agent.inbox.list).map(({ id }) => id)).toEqual([second.id, withdrawn.id, third.id])
    expect(yield* agent.inbox.update(second.id, "edited second")).toBe(true)
    expect(yield* agent.inbox.remove(withdrawn.id)).toMatchObject({ id: withdrawn.id })
    expect(yield* Effect.flip(withdrawn.await)).toMatchObject({ _tag: "AgentError" })
    expect(calls).toEqual(["first"])

    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("first")
    expect(yield* second.await).toBe("edited second")
    expect(yield* third.await).toBe("third")
    expect(calls).toEqual(["first", "edited second", "third"])
    expect(secondOutput).toEqual(["edited second"])
    expect(thirdOutput).toEqual(["third"])
    expect(yield* agent.inbox.list).toEqual([])
  })))
})
