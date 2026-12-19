import {
  AgentEvents,
  Agents,
  type AgentState,
  Llm,
  Model,
  SessionManager,
  Tools,
  TurnId,
  withOutput
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Option, Queue, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"
import { modelStream } from "./model-stream.ts"

const selection = { model: Model.make({ providerId: "test", id: "test-model" }) }

test("agents keep model and effort together across refreshes and provider resolution", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const ref = Model.make({ providerId: "company", id: "internal", reasoningEffort: "high" })
    yield* launched.events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        expect(step.request.model).toStrictEqual(ref)
        expect((yield* step.refreshRequest).model).toStrictEqual(ref)
      })
    )
    yield* llm.registerProvider(ref.providerId, (id, options) =>
      LanguageModel.make({
        generateText: () => Effect.die("Expected streaming"),
        streamText: () =>
          modelStream(Effect.succeed([
            { type: "text-delta", id: "reply", delta: `${id}/${options?.reasoningEffort}` }
          ]))
      }))
    const input = { ...ref }
    const agent = yield* agents.create({ model: input })
    input.id = Model.Id.make("changed")
    expect(agent.model).toStrictEqual(ref)
    expect(Object.isFrozen(agent.model)).toBe(true)
    expect(yield* agent.send("Hello")).toBe("internal/high")
  })))
})

test("agents send turns to their own sessions and stop work when disposed", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const hostScope = yield* Scope.fork(yield* Effect.scope)
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") }).pipe(Scope.provide(hostScope))
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const sessions = yield* launched.registry.get(SessionManager)
    const entered = yield* Deferred.make<void>()
    const provider = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt }) =>
        modelStream(Effect.suspend(() => {
          const last = prompt.content.at(-1)
          return last?.role === "user" && last.content.some((part) => part.type === "text" && part.text === "wait")
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed([{ type: "text-delta", id: "reply", delta: "hello" }])
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(provider))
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
    expect(yield* first.session.history).toMatchObject([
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt }) =>
        modelStream(Effect.gen(function*() {
          const last = prompt.content.at(-1)
          const part = last?.role === "user" ? last.content[0] : undefined
          const text = part?.type === "text" ? part.text : ""
          calls.push(text)
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return [{ type: "text-delta", id: "reply", delta: text }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(provider))
    const agent = yield* agents.create(selection)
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

test("agent observers see queue edits and an atomic transition from pending message to active turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const modelStarted = yield* Queue.unbounded<void>()
    const release = yield* Deferred.make<void>()
    const provider = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () =>
        modelStream(
          Queue.offer(modelStarted, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as([{ type: "text-delta", id: "reply", delta: "done" }])
          )
        )
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(provider))
    const agent = yield* agents.create(selection)
    const states = yield* Queue.unbounded<AgentState>()
    const observer = yield* agent.observeState.pipe(
      Stream.runForEach((state) => Queue.offer(states, state)),
      Effect.forkScoped
    )
    const next = Queue.take(states)
    expect(yield* next).toEqual({ inbox: [], activeTurn: undefined })

    const first = yield* agent.submit("first")
    const firstTurn = TurnId.make(first.id)
    expect(yield* next).toMatchObject({ inbox: [{ id: first.id }], activeTurn: undefined })
    expect(yield* next).toEqual({ inbox: [], activeTurn: firstTurn })
    yield* Queue.take(modelStarted)

    const second = yield* agent.submit("second")
    expect(yield* next).toMatchObject({ inbox: [{ id: second.id, text: "second" }], activeTurn: firstTurn })
    expect(yield* agent.inbox.update(second.id, "edited")).toBe(true)
    const edited = yield* next
    expect(edited).toMatchObject({ inbox: [{ id: second.id, text: "edited" }], activeTurn: firstTurn })
    expect(yield* Stream.runHead(agent.observeState)).toEqual(Option.some(edited))

    const withdrawn = yield* agent.submit("withdrawn")
    expect(yield* next).toMatchObject({ inbox: [{ id: second.id }, { id: withdrawn.id }], activeTurn: firstTurn })
    expect(yield* agent.inbox.remove(withdrawn.id)).toMatchObject({ id: withdrawn.id })
    expect(yield* next).toEqual(edited)
    const steered = yield* agent.submit("steered")
    expect(yield* next).toMatchObject({ inbox: [{ id: second.id }, { id: steered.id, target: "next-turn" }] })
    expect(yield* agent.inbox.move(steered.id, "next-step")).toBe(true)
    expect(yield* next).toMatchObject({ inbox: [{ id: second.id }, { id: steered.id, target: "next-step" }] })

    expect(yield* agent.cancelTurn(firstTurn)).toBe(true)
    const afterCancel = yield* Stream.runHead(agent.observeState)
    expect(Option.isSome(afterCancel) && afterCancel.value.activeTurn !== firstTurn).toBe(true)
    expect(yield* next).toMatchObject({ inbox: [{ id: second.id, text: "edited" }], activeTurn: undefined })
    expect(yield* next).toEqual({ inbox: [], activeTurn: TurnId.make(second.id) })
    yield* Queue.take(modelStarted)
    yield* Deferred.succeed(release, undefined)
    expect(yield* second.await).toBe("done")
    expect(yield* Stream.runHead(agent.observeState)).toEqual(Option.some({ inbox: [], activeTurn: undefined }))
    expect(yield* next).toEqual({ inbox: [], activeTurn: undefined })

    yield* agent.dispose
    yield* Fiber.join(observer)
    expect(yield* Stream.runHead(agent.observeState)).toEqual(Option.none())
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt }) =>
        modelStream(Effect.sync(() => {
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
          return [{ type: "text-delta", id: "reply", delta: `reply ${requests.length}` }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(provider))
    const agent = yield* agents.create(selection)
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () =>
        modelStream(Effect.gen(function*() {
          const step = requests++
          const started = entered[step]
          const proceed = release[step]
          if (started === undefined || proceed === undefined) throw new Error("Unexpected request past the step limit")
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(proceed)
          return [{ type: "text-delta", id: "reply", delta: `reply ${step + 1}` }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(provider))
    const agent = yield* agents.create({ ...selection, maxSteps: 2 })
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
    expect(yield* agent.session.history).toMatchObject([
      { kind: "user", text: "first" },
      { kind: "assistant", text: "reply 1" },
      { kind: "user", text: "continue" },
      { kind: "assistant", text: "reply 2" }
    ])
  })))
})
