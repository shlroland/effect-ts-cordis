import { Agents, Llm, Sessions, Tools, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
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

test("new and promoted steering enter the current turn after its tool results", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const toolStarted = yield* Deferred.make<void>()
    const releaseTool = yield* Deferred.make<void>()
    const requests: Array<Array<string>> = []
    yield* tools.register({
      name: "wait",
      description: "Wait for the next step",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () =>
        Deferred.succeed(toolStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseTool)), Effect.as(null))
    })
    const provider = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          const inputs = prompt.content.flatMap((message) =>
            message.role === "user"
              ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
              : []
          )
          requests.push(inputs)
          if (requests.length === 1) return [{ type: "tool-call", id: "wait", name: "wait", params: {} }]
          if (requests.length === 2) {
            expect(prompt.content[3]).toMatchObject({ role: "tool", content: [{ id: "wait" }] })
          }
          return [{ type: "text", text: `reply ${requests.length}` }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(provider))
    const agent = yield* agents.create({ provider: "test", model: "test-model" })
    expect(yield* Effect.flip(agent.steer("idle"))).toMatchObject({ _tag: "AgentError" })
    const first = yield* agent.submit("first")
    yield* Deferred.await(toolStarted)
    const queued = yield* agent.submit("queued")
    const promoted = yield* agent.submit("promoted")
    expect(yield* agent.inbox.move(promoted.id, "next-step")).toBe(true)
    const steer = yield* agent.steer("insert")
    expect(yield* agent.inbox.update(steer.id, "edited insert")).toBe(true)
    expect(yield* agent.inbox.list).toMatchObject([
      { id: queued.id, target: "next-turn" },
      { id: promoted.id, target: "next-step" },
      { id: steer.id, target: "next-step" }
    ])
    expect(requests).toEqual([["first"]])

    yield* Deferred.succeed(releaseTool, undefined)
    expect(yield* first.await).toBe("reply 2")
    expect(yield* promoted.await).toBe("reply 2")
    expect(yield* steer.await).toBe("reply 2")
    expect(yield* queued.await).toBe("reply 3")
    expect(requests).toEqual([
      ["first"],
      ["first", "promoted", "edited insert"],
      ["first", "promoted", "edited insert", "queued"]
    ])
    expect(yield* agent.inbox.update(steer.id, "too late")).toBe(false)
  })))
})

test("steering can continue a text reply within the turn's step limit", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
    const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
    let requests = 0
    const provider = yield* LanguageModel.make({
      generateText: () =>
        Effect.gen(function*() {
          const step = requests++
          const started = entered[step]
          const proceed = release[step]
          if (started === undefined || proceed === undefined) throw new Error("Unexpected request past the step limit")
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(proceed)
          return [{ type: "text", text: `reply ${step + 1}` }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(provider))
    const agent = yield* agents.create({ provider: "test", model: "test-model", maxSteps: 2 })
    const first = yield* agent.submit("first")
    yield* Deferred.await(entered[0])
    const steering = yield* agent.steer("continue")
    yield* Deferred.succeed(release[0], undefined)
    yield* Deferred.await(entered[1])
    const late = yield* agent.steer("past the step limit")
    yield* Deferred.succeed(release[1], undefined)
    expect(yield* first.await).toBe("reply 2")
    expect(yield* steering.await).toBe("reply 2")
    expect(yield* Effect.flip(late.await)).toMatchObject({ _tag: "AgentError" })
    expect(yield* agent.inbox.list).toEqual([])
    expect(yield* agent.session.history).toEqual([
      { kind: "user", text: "first" },
      { kind: "assistant", text: "reply 1" },
      { kind: "user", text: "continue" },
      { kind: "assistant", text: "reply 2" }
    ])
  })))
})
