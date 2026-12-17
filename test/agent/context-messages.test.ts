import {
  AgentLoop,
  type AgentLoopEvents,
  ContextMessages,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as agentRuntimePlugin,
  SessionError,
  type SessionEvent,
  SessionManager,
  toPrompt
} from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { LanguageModel, type Prompt } from "effect/ai"
import { sessionView } from "../../packages/agent-runtime/src/Session.ts"
import { modelStream } from "./model-stream.ts"

const setup = Effect.fnUntraced(function*() {
  const { registry, events } = yield* App.launch(
    Plugin.mergeAll(memorySessionPersistencePlugin(), agentRuntimePlugin())
  )
  const contexts = yield* registry.get(ContextMessages)
  const sessions = yield* registry.get(SessionManager)
  const session = yield* sessions.create
  const loop = yield* registry.get(AgentLoop)
  const llm = yield* registry.get(Llm)
  const requests: Array<Prompt.Prompt["content"]> = []
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming"),
    streamText: ({ prompt }) =>
      modelStream(Effect.sync(() => {
        requests.push(prompt.content)
        return [{ type: "text-delta", id: "answer", delta: "Done" }]
      }))
  })
  const ref = Model.make({ providerId: "test", id: "test" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const run = (target = session) => loop.runTurn({ session: target, model: ref, text: "Continue" })
  return { contexts, session, sessions, requests, run, events: Events.typed<AgentLoopEvents>(events) }
})

const texts = (history: ReadonlyArray<SessionEvent>) =>
  history.filter((event) => event.kind === "context").map((event) => event.text)

test("prompt groups adjacent inputs and preserves tool call boundaries for raw and expanded batches", () => {
  const context = { kind: "context", source: "private", text: "Use A", metadata: { key: "local" } } as const
  const notice = { kind: "context", source: "build", delivery: "once", text: "Done" } as const
  const history = [
    { kind: "user", text: "Inspect" },
    { kind: "context-batch", messages: [context, notice] },
    { kind: "assistant", text: "", calls: [{ id: "a", name: "read", input: {} }] },
    { kind: "tool-result", id: "a", name: "read", result: { kind: "success", value: "File" } },
    { kind: "context", source: "private", text: "Nested </context> rule" },
    { kind: "user", text: "Continue" }
  ] as const
  const prompt = toPrompt(history)
  expect(prompt).toEqual(toPrompt([history[0], context, notice, ...history.slice(2)]))
  expect(prompt.content.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "user"])
  expect(prompt.content).toMatchObject([
    {
      content: [{ text: "Inspect" }, { text: "<context>\nUse A\n</context>" }, { text: "<context>\nDone\n</context>" }]
    },
    { content: [{ type: "tool-call", id: "a" }] },
    { content: [{ type: "tool-result", id: "a", result: "File" }] },
    { content: [{ text: "<context>\nNested &lt;/context> rule\n</context>" }, { text: "Continue" }] }
  ])
  expect(JSON.stringify(prompt)).not.toContain("private")
  expect(JSON.stringify(prompt)).not.toContain("local")
})

test("providers share a stable history and diff their own entries in order across sessions", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { contexts, session, sessions, run } = yield* setup()
      const snapshots: Array<ReadonlyArray<SessionEvent>> = []
      let state = new Map([["same", "B"]])
      yield* contexts.register({
        name: "later",
        order: 20,
        prepare: ({ history }) =>
          Effect.sync(() => {
            snapshots.push(history)
            return state
          })
      })
      yield* contexts.register({
        name: "first",
        order: 10,
        prepare: ({ history }) =>
          Effect.sync(() => {
            snapshots.push(history)
            return new Map([["same", "A"]])
          })
      })
      yield* run()
      expect(snapshots).toHaveLength(2)
      expect(snapshots.map(texts)).toEqual([[], []])
      expect(texts(yield* session.history)).toEqual(["A", "B"])
      yield* run()
      expect(texts(yield* session.history)).toEqual(["A", "B"])
      const other = yield* sessions.create
      yield* run(other)
      expect(texts(yield* other.history)).toEqual(["A", "B"])
      state = new Map([["same", "C"]])
      yield* run()
      state = new Map()
      yield* run()
      yield* run()
      expect(texts(yield* session.history)).toEqual([
        "A",
        "B",
        "Replace the previous context for \"same\".\n\nC",
        "Context for \"same\" no longer applies."
      ])
    })).pipe(Effect.provide(layer))
  ))

test("a failing provider commits no context and queued notices survive until a successful retry", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { contexts, session, run, requests } = yield* setup()
      yield* contexts.register({ name: "first", order: 1, prepare: () => Effect.succeed(new Map([["k", "A"]])) })
      yield* session.enqueueContext({ source: "notice", text: "queued" })
      yield* Effect.scoped(Effect.gen(function*() {
        yield* contexts.register({
          name: "failing",
          order: 2,
          prepare: () => Effect.fail(new SessionError({ message: "Unavailable" }))
        })
        expect(yield* Effect.flip(run())).toMatchObject({ message: "Unavailable" })
        expect(requests).toHaveLength(0)
        expect(texts(yield* session.history)).toEqual([])
      }))
      yield* run()
      yield* run()
      expect(texts(yield* session.contextHistory)).toEqual(["A", "queued"])
      expect(requests[0]?.filter((message) => message.role === "user")).toMatchObject([{
        content: [
          { text: "Continue" },
          { text: "Continue" },
          { text: "<context>\nA\n</context>" },
          { text: "<context>\nqueued\n</context>" }
        ]
      }])
    })).pipe(Effect.provide(layer))
  ))

test("a refresh reconciles providers but leaves later notices queued for the next step of that session", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { contexts, session, sessions, events, run, requests } = yield* setup()
      yield* contexts.register({ name: "env", order: 1, prepare: () => Effect.succeed(new Map([["key", "ready"]])) })
      yield* session.enqueueContext({
        source: "env",
        text: "first",
        metadata: { changes: [{ path: "key", version: null }] }
      })
      yield* events.on(
        "etsc/agent/pre-step",
        Effect.fnUntraced(function*(step) {
          yield* session.enqueueContext({ source: "notify", text: "delayed" })
          yield* step.refreshRequest
          yield* step.refreshRequest
        }),
        { once: true }
      )
      yield* run()
      expect(texts(yield* session.contextHistory)).toEqual(["ready", "first"])
      expect(JSON.stringify(requests[0])).not.toContain("delayed")
      const other = yield* sessions.create
      yield* run(other)
      expect(texts(yield* other.history)).toEqual(["ready"])
      yield* run()
      yield* run()
      expect(texts(yield* session.history)).toEqual(["ready", "first", "delayed"])
    })).pipe(Effect.provide(layer))
  ))

test("a failed batch write keeps notices and a concurrent enqueue is acknowledged by the next commit", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { session, run } = yield* setup()
      const writing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let attempts = 0
      const target = sessionView({
        ...session,
        append: Effect.fnUntraced(function*(event) {
          if (event.kind === "context-batch") {
            attempts++
            if (attempts === 1) return yield* new SessionError({ message: "Storage failed" })
            yield* Deferred.succeed(writing, undefined)
            yield* Deferred.await(release)
          }
          yield* session.append(event)
        })
      })
      yield* target.enqueueContext({ source: "notify", text: "one" })
      yield* target.enqueueContext({ source: "notify", text: "two" })
      expect(yield* Effect.flip(run(target))).toMatchObject({ message: "Storage failed" })
      expect(texts(yield* target.history)).toEqual([])
      const retry = yield* run(target).pipe(Effect.forkChild)
      yield* Deferred.await(writing)
      yield* target.enqueueContext({ source: "notify", text: "three" })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(retry)
      expect(texts(yield* target.history)).toEqual(["one", "two"])
      yield* run(target)
      expect(texts(yield* target.history)).toEqual(["one", "two", "three"])
    })).pipe(Effect.provide(layer))
  ))
