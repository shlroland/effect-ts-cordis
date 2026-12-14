import { type AgentEvent, attach, snapshot } from "@etsc/agent-headless"
import {
  Agents,
  Llm,
  memorySessionPersistencePlugin,
  type OutputDelta,
  plugin as runtime,
  RuntimeEvent,
  SessionError,
  withOutput
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { EventFeed } from "@etsc/event"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { LanguageModel, type Response } from "effect/ai"
import { modelStream } from "./model-stream.ts"

const selection = { provider: "test", model: "test" }
const setup = Effect.fnUntraced(function*(streamText: () => Stream.Stream<Response.StreamPartEncoded>) {
  const app = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), runtime()))
  const agents = yield* app.registry.get(Agents)
  const llm = yield* app.registry.get(Llm)
  const model = yield* LanguageModel.make({ generateText: () => Effect.die("Expected streaming"), streamText })
  yield* llm.registerProvider("test", () => Effect.succeed(model))
  return agents
})

const reply = (text: string) => modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: text }]))

test("a headless host reads the running turn and queue without taking ownership of the agent", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const agents = yield* setup(() =>
      modelStream(Effect.gen(function*() {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
        return [{ type: "text-delta", id: "reply", delta: "done" }] as const
      }))
    )
    const agent = yield* agents.create(selection)
    const first = yield* agent.submit("first")
    yield* Deferred.await(entered)
    const next = yield* agent.submit("next")
    const running = yield* snapshot(agent)
    expect(running.sessionId).toBe(agent.id)
    expect(running.activeTurn).toBeDefined()
    expect(running.inbox.map(({ id }) => id)).toEqual([next.id])
    expect(running.history).toMatchObject([{ kind: "user", text: "first" }])

    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("done")
    expect(yield* next.await).toBe("done")
    const idle = yield* snapshot(agent)
    expect(idle.activeTurn).toBeUndefined()
    expect(idle.inbox).toEqual([])
    expect(idle.history).toEqual(yield* agent.session.history)
    yield* agent.dispose
    expect((yield* Effect.flip(snapshot(agent)))._tag).toBe("AgentError")
    expect((yield* Effect.flip(attach(agent)))._tag).toBe("AgentError")
  }))))

test("attach buffers the first delta during the initial history read and isolates agents", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const agents = yield* setup(() => reply("first"))
    const agent = yield* agents.create(selection)
    const other = yield* agents.create(selection)
    expect(agent.events).not.toHaveProperty("publish")
    expect(agent.events).not.toHaveProperty("close")
    const reading = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const connecting = yield* Effect.forkChild(attach({
      ...agent,
      session: {
        ...agent.session,
        history: agent.session.history.pipe(
          Effect.tap(() => Deferred.succeed(reading, undefined)),
          Effect.tap(() => Deferred.await(release))
        )
      }
    }))
    yield* Deferred.await(reading)
    yield* agent.send("during attach")
    yield* Deferred.succeed(release, undefined)
    const connection = yield* Fiber.join(connecting)
    expect(connection.initial.history).toEqual([])
    yield* other.send("elsewhere")
    yield* agent.dispose
    const events = yield* Stream.runCollect(connection.events)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: "text-delta",
      sessionId: agent.id,
      step: 1,
      blockId: "reply",
      text: "first"
    })
    expect(Schema.is(RuntimeEvent)(events[0])).toBe(true)
  }))))

test("a late subscriber joins the active turn, survives another disconnect and sees the next step", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const release = yield* Deferred.make<void>()
    let calls = 0
    const agents = yield* setup(() => {
      if (++calls > 1) return reply("steered")
      return Stream.make({ type: "text-delta", id: "reply", delta: "early" }).pipe(
        Stream.concat(Stream.unwrap(Effect.as(Deferred.await(release), reply("late"))))
      )
    })
    const agent = yield* agents.create(selection)
    const owner = yield* Scope.fork(yield* Effect.scope)
    const early = yield* attach(agent).pipe(Scope.provide(owner))
    const received = yield* Queue.unbounded<AgentEvent>()
    const reader = yield* Effect.forkScoped(Stream.runForEach(early.events, (event) => Queue.offer(received, event)))
    const first = yield* agent.submit("start")
    const delta = yield* Queue.take(received)
    expect(delta.text).toBe("early")
    const late = yield* attach(agent)
    expect(late.initial.activeTurn).toBe(delta.turnId)
    const steer = yield* agent.steer("one more step")
    yield* Scope.close(owner, Exit.void)
    yield* Fiber.join(reader)
    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("steered")
    expect(yield* steer.await).toBe("steered")
    yield* agent.dispose
    expect(yield* Stream.runCollect(late.events)).toMatchObject([
      { text: "late", turnId: delta.turnId, step: 1 },
      { text: "steered", turnId: delta.turnId, step: 2 }
    ])
  }))))

test("reasoning requires opt-in for both live and committed blocks and withOutput still works", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const agents = yield* setup(() =>
      modelStream(Effect.succeed([
        { type: "reasoning-delta", id: "block", delta: "plan" },
        { type: "text-delta", id: "block", delta: "" },
        { type: "text-delta", id: "block", delta: "done" }
      ]))
    )
    const agent = yield* agents.create(selection)
    const normal = yield* attach(agent)
    const verbose = yield* attach(agent, { includeReasoning: true })
    const output: Array<OutputDelta> = []
    expect(yield* agent.send("go").pipe(withOutput((delta) => output.push(delta)))).toBe("done")
    expect(output).toEqual([{ type: "reasoning", text: "plan" }, { type: "text", text: "done" }])
    const plainHistory = (yield* attach(agent)).initial.history
    const fullHistory = (yield* attach(agent, { includeReasoning: true })).initial.history
    expect(plainHistory.at(-1)).toMatchObject({ content: [{ type: "text", text: "done" }] })
    expect(fullHistory.at(-1)).toMatchObject({ content: output })
    expect(yield* agent.session.history).toEqual(fullHistory)
    yield* agent.dispose
    expect(yield* Stream.runCollect(normal.events)).toMatchObject([{ kind: "text-delta", text: "done" }])
    expect(yield* Stream.runCollect(verbose.events)).toMatchObject([
      { kind: "reasoning-delta", blockId: "block", text: "plan" },
      { kind: "text-delta", blockId: "block", text: "done" }
    ])
  }))))

test("a stalled connection overflows independently while the agent and another host keep running", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const agents = yield* setup(() => reply("ok"))
    expect((yield* Effect.flip(agents.create({ ...selection, eventCapacity: 0 })))._tag).toBe("AgentError")
    const agent = yield* agents.create({ ...selection, eventCapacity: 1 })
    const slow = yield* attach(agent)
    const fast = yield* attach(agent)
    const received = yield* Queue.unbounded<AgentEvent>()
    const reader = yield* Effect.forkScoped(Stream.runForEach(fast.events, (event) => Queue.offer(received, event)))
    expect(yield* agent.send("first")).toBe("ok")
    const first = yield* Queue.take(received)
    expect(yield* agent.send("second")).toBe("ok")
    const second = yield* Queue.take(received)
    expect(first.turnId).not.toBe(second.turnId)
    expect(yield* Effect.flip(Stream.runCollect(slow.events))).toBeInstanceOf(EventFeed.OverflowError)
    yield* agent.dispose
    yield* Fiber.join(reader)
  }))))

test("a failed snapshot releases its subscription before returning the error", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const agents = yield* setup(() => reply("ok"))
    const agent = yield* agents.create(selection)
    let released = false
    const failure = new SessionError({ message: "history unavailable" })
    const failed = yield* Effect.flip(attach({
      ...agent,
      events: {
        subscribe: agent.events.subscribe.pipe(Effect.tap(() =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              released = true
            })
          )
        ))
      },
      session: { ...agent.session, history: Effect.fail(failure) }
    }))
    expect(failed).toBe(failure)
    expect(released).toBe(true)
    expect(yield* agent.send("still running")).toBe("ok")
  }))))

test("cancelling a turn keeps the connection live until the agent is disposed", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const agents = yield* setup(() =>
      Stream.make({ type: "text-delta", id: "reply", delta: "partial" }).pipe(Stream.concat(Stream.never))
    )
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    const received = yield* Queue.unbounded<AgentEvent>()
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(connection.events, (event) => Queue.offer(received, event))
    )
    yield* agent.submit("cancel me")
    const first = yield* Queue.take(received)
    expect(yield* agent.cancelTurn(first.turnId)).toBe(true)
    yield* agent.submit("dispose me")
    const second = yield* Queue.take(received)
    expect(second.turnId).not.toBe(first.turnId)
    yield* agent.dispose
    yield* Fiber.join(reader)
  }))))
