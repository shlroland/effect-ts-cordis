import { type AgentEvent, attach, snapshot } from "@etsc/agent-headless"
import {
  AgentLoop,
  Agents,
  Llm,
  memorySessionPersistencePlugin,
  type OutputDelta,
  plugin as runtime,
  RuntimeEvent,
  SessionError,
  ToolError,
  Tools,
  withOutput
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { EventFeed } from "@etsc/event"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { LanguageModel, type Response } from "effect/ai"
import { modelStream } from "./model-stream.ts"

type TextDelta = Extract<AgentEvent, { kind: "text-delta" }>
const isText = (event: AgentEvent): event is TextDelta => event.kind === "text-delta"
const selection = { provider: "test", model: "test" }
const setup = Effect.fnUntraced(function*(streamText: () => Stream.Stream<Response.StreamPartEncoded>) {
  const app = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), runtime()))
  const agents = yield* app.registry.get(Agents)
  const llm = yield* app.registry.get(Llm)
  const model = yield* LanguageModel.make({ generateText: () => Effect.die("Expected streaming"), streamText })
  yield* llm.registerProvider("test", () => Effect.succeed(model))
  return { agents, tools: yield* app.registry.get(Tools), loop: yield* app.registry.get(AgentLoop) }
})

const reply = (text: string) => modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: text }]))

test("a headless host reads the running turn and queue without taking ownership of the agent", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const { agents } = yield* setup(() =>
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
    const { agents } = yield* setup(() => reply("first"))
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
    expect(events.map((event) => event.kind)).toEqual([
      "state-changed",
      "state-changed",
      "input-claimed",
      "turn-started",
      "text-delta",
      "assistant-committed",
      "turn-ended",
      "state-changed"
    ])
    expect(events[0]).toMatchObject({ inbox: [{ text: "during attach" }] })
    expect(events.at(-1)).toMatchObject({ activeTurn: undefined, inbox: [] })
    expect(events.find(isText)).toMatchObject({
      kind: "text-delta",
      sessionId: agent.id,
      step: 1,
      blockId: "reply",
      text: "first"
    })
    expect(events.every(Schema.is(RuntimeEvent))).toBe(true)
    expect(events.every((event) => event.sessionId === agent.id)).toBe(true)
  }))))

test("a late subscriber joins the active turn, survives another disconnect and sees the next step", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const release = yield* Deferred.make<void>()
    let calls = 0
    const { agents } = yield* setup(() => {
      if (++calls > 1) return reply("steered")
      return Stream.make({ type: "text-delta", id: "reply", delta: "early" }).pipe(
        Stream.concat(Stream.unwrap(Effect.as(Deferred.await(release), reply("late"))))
      )
    })
    const agent = yield* agents.create(selection)
    const owner = yield* Scope.fork(yield* Effect.scope)
    const early = yield* attach(agent).pipe(Scope.provide(owner))
    const received = yield* Queue.unbounded<TextDelta>()
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(Stream.filter(early.events, isText), (event) => Queue.offer(received, event))
    )
    const first = yield* agent.submit("start")
    const delta = yield* Queue.take(received)
    expect(delta.text).toBe("early")
    const late = yield* attach(agent)
    expect(late.initial.activeTurn).toBe(delta.turnId)
    const withdrawn = yield* agent.steer("ignore")
    yield* agent.inbox.remove(withdrawn.id)
    const steer = yield* agent.submit("draft")
    yield* agent.inbox.update(steer.id, "one more step")
    yield* agent.inbox.move(steer.id, "next-step")
    yield* Scope.close(owner, Exit.void)
    yield* Fiber.join(reader)
    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("steered")
    expect(yield* steer.await).toBe("steered")
    yield* agent.dispose
    const events = yield* Stream.runCollect(late.events)
    expect(events.filter((event) => event.kind === "input-claimed")).toMatchObject([
      { target: "next-step", submissionId: steer.id, text: "one more step", turnId: delta.turnId }
    ])
    expect(events.filter((event) => event.kind === "state-changed").map((event) => event.inbox)).toMatchObject([
      [{ id: withdrawn.id }],
      [],
      [{ id: steer.id, target: "next-turn", text: "draft" }],
      [{ id: steer.id, target: "next-turn", text: "one more step" }],
      [{ id: steer.id, target: "next-step", text: "one more step" }],
      [],
      []
    ])
    expect(events.filter(isText)).toMatchObject([
      { text: "late", turnId: delta.turnId, step: 1 },
      { text: "steered", turnId: delta.turnId, step: 2 }
    ])
  }))))

test("reasoning requires opt-in for both live and committed blocks and withOutput still works", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents } = yield* setup(() =>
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
    const plain = yield* Stream.runCollect(normal.events)
    const full = yield* Stream.runCollect(verbose.events)
    expect(plain.some((event) => event.kind === "reasoning-delta")).toBe(false)
    expect(plain.find((event) => event.kind === "assistant-committed")?.content).toEqual([{
      type: "text",
      text: "done"
    }])
    expect(full.find((event) => event.kind === "assistant-committed")?.content).toEqual(output)
    expect(full.filter((event) => event.kind === "reasoning-delta" || isText(event))).toMatchObject([
      { kind: "reasoning-delta", blockId: "block", text: "plan" },
      { kind: "text-delta", blockId: "block", text: "done" }
    ])
  }))))

test("a stalled connection overflows independently while the agent and another host keep running", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents } = yield* setup(() => reply("ok"))
    expect((yield* Effect.flip(agents.create({ ...selection, eventCapacity: 0 })))._tag).toBe("AgentError")
    const agent = yield* agents.create({ ...selection, eventCapacity: 8 })
    const slow = yield* attach(agent)
    const fast = yield* attach(agent)
    const received = yield* Queue.unbounded<Extract<AgentEvent, { kind: "turn-ended" }>>()
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(
        fast.events,
        (event) => event.kind === "turn-ended" ? Queue.offer(received, event) : Effect.void
      )
    )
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
    const { agents } = yield* setup(() => reply("ok"))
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
    const { agents } = yield* setup(() =>
      Stream.make({ type: "text-delta", id: "reply", delta: "partial" }).pipe(Stream.concat(Stream.never))
    )
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    const received = yield* Queue.unbounded<TextDelta>()
    const events: Array<AgentEvent> = []
    const reader = yield* Effect.forkScoped(
      Stream.runForEach(connection.events, (event) => {
        events.push(event)
        return isText(event) ? Queue.offer(received, event) : Effect.void
      })
    )
    yield* agent.submit("cancel me")
    const first = yield* Queue.take(received)
    expect(yield* agent.cancelTurn(first.turnId)).toBe(true)
    yield* agent.submit("dispose me")
    const second = yield* Queue.take(received)
    expect(second.turnId).not.toBe(first.turnId)
    yield* agent.dispose
    yield* Fiber.join(reader)
    for (const { turnId } of [first, second]) {
      expect(events.filter((event) => "turnId" in event && event.turnId === turnId).slice(-2)).toMatchObject([
        { kind: "assistant-committed", status: "interrupted", text: "partial" },
        { kind: "turn-ended", status: "interrupted" }
      ])
    }
  }))))

const probe = {
  name: "probe",
  description: "Test a call",
  inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ value: Schema.String }))
}

const call = (id: string, value = id) => ({ type: "tool-call", name: probe.name, id, params: { value } } as const)

test("parallel calls publish their committed records in order even when the second finishes first", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const release = yield* Deferred.make<void>()
    let step = 0
    const { agents, tools } = yield* setup(() =>
      ++step === 1 ? modelStream(Effect.succeed([call("slow"), call("fast")])) : reply("done")
    )
    yield* tools.register({
      ...probe,
      parallelSafe: true,
      run: ({ value }) => value === "slow" ? Effect.as(Deferred.await(release), value) : Effect.succeed(value)
    })
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    const reader = yield* Effect.forkScoped(Stream.runCollect(connection.events.pipe(
      Stream.tap((event) =>
        event.kind === "tool-result" && event.callId === "fast"
          ? Deferred.succeed(release, undefined)
          : Effect.void
      )
    )))
    const submission = yield* agent.submit("run both")
    expect(yield* submission.await).toBe("done")
    const records = yield* agent.session.currentRecords
    yield* agent.dispose
    const events = yield* Fiber.join(reader)
    expect(events.every(Schema.is(RuntimeEvent))).toBe(true)
    const turnId = events.find((event) => event.kind === "turn-started")?.turnId
    expect(events.find((event) => event.kind === "input-claimed")).toMatchObject({
      turnId,
      submissionId: submission.id,
      target: "next-turn",
      text: "run both"
    })
    const calls = events.filter((event) => "callId" in event)
    for (const callId of ["slow", "fast"]) {
      const position = { turnId, step: 1, callId, name: "probe" }
      expect(calls.filter((event) => event.callId === callId)).toMatchObject([
        { ...position, kind: "tool-queued", input: { value: callId } },
        { ...position, kind: "tool-started" },
        { ...position, kind: "tool-result", result: { kind: "success", value: callId } }
      ])
    }
    expect(calls.filter((event) => event.kind === "tool-result").map((event) => event.callId)).toEqual(["fast", "slow"])
    const persisted = records.flatMap(({ data }) =>
      data && typeof data === "object" && "id" in data && "kind" in data ? [[data.kind, data.id]] : []
    )
    expect(persisted).toEqual(calls.map((event) => [event.kind, event.callId]))
    expect(events.filter((event) => event.kind === "assistant-committed")).toMatchObject([
      { step: 1, text: "", status: "completed" },
      { step: 2, text: "done", status: "completed" }
    ])
  }))))

test("denial skips tool-started, handler failures are reported, and reused call IDs stay distinct by step", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    let step = 0
    let executions = 0
    const { agents, tools } = yield* setup(() =>
      ++step <= 2 ? modelStream(Effect.succeed([call("same")])) : reply("recovered")
    )
    yield* tools.registerPolicy({
      visible: () => true,
      authorize: ({ step }) => step === 1 ? Effect.fail(new ToolError({ message: "denied" })) : Effect.void
    })
    yield* tools.register({
      ...probe,
      run: () => {
        executions++
        return Effect.fail(new ToolError({ message: "handler failed" }))
      }
    })
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    expect(yield* agent.send("try twice")).toBe("recovered")
    yield* agent.dispose
    const events = yield* Stream.runCollect(connection.events)
    expect(executions).toBe(1)
    expect(events.filter((event) => "callId" in event && event.callId === "same")).toMatchObject([
      { step: 1, kind: "tool-queued" },
      { step: 1, kind: "tool-result", result: { kind: "failure", message: "denied" } },
      { step: 2, kind: "tool-queued" },
      { step: 2, kind: "tool-started" },
      { step: 2, kind: "tool-result", result: { kind: "failure", message: "handler failed" } }
    ])
    expect(events.find((event) => event.kind === "turn-ended")?.status).toBe("completed")
  }))))

test("cancelling an executing tool reports its unknown outcome exactly once", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const entered = yield* Deferred.make<void>()
    const { agents, tools } = yield* setup(() => modelStream(Effect.succeed([call("pending")])))
    yield* tools.register({
      ...probe,
      run: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
    })
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    yield* agent.submit("start")
    yield* Deferred.await(entered)
    const id = yield* agent.activeTurn
    if (!id) throw new Error("Expected an active turn")
    expect(yield* agent.cancelTurn(id)).toBe(true)
    yield* agent.dispose
    const events = yield* Stream.runCollect(connection.events)
    expect(events.filter((event) => event.kind === "tool-result")).toMatchObject([
      { callId: "pending", result: { kind: "failure", message: expect.stringContaining("outcome unknown") } }
    ])
    expect(events.find((event) => event.kind === "turn-ended")?.status).toBe("interrupted")
  }))))

test("a model output limit commits incomplete text before the failed turn ends", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents } = yield* setup(() =>
      Stream.make(
        { type: "text-delta", id: "reply", delta: "partial" },
        { type: "finish", reason: "length", usage: { inputTokens: {}, outputTokens: {} } }
      )
    )
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent)
    yield* Effect.flip(agent.send("go"))
    yield* agent.dispose
    const events = yield* Stream.runCollect(connection.events)
    expect(events.slice(-3)).toMatchObject([
      { kind: "assistant-committed", status: "incomplete", reason: "output-limit", text: "partial" },
      { kind: "turn-ended", status: "failed" },
      { kind: "state-changed", activeTurn: undefined }
    ])
  }))))

for (const kind of ["turn-started", "tool-started", "tool-result", "assistant", "turn-ended"] as const) {
  test(`a failed ${kind} write never publishes a successful commit for that record`, () =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { agents, loop, tools } = yield* setup(() =>
        kind === "tool-started" || kind === "tool-result"
          ? modelStream(Effect.succeed([call("test")]))
          : reply("output")
      )
      let executions = 0
      yield* tools.register({
        ...probe,
        run: () => Effect.sync(() => ++executions)
      })
      const agent = yield* agents.create(selection)
      const failure = new SessionError({ message: "write failed" })
      const events: Array<RuntimeEvent> = []
      const error = yield* Effect.flip(loop.runTurn({
        ...selection,
        text: "go",
        session: {
          ...agent.session,
          append: (record) =>
            record.kind === kind && (record.kind !== "tool-result" || record.result.kind === "success")
              ? Effect.fail(failure)
              : agent.session.append(record)
        },
        publisher: {
          publish: (event) =>
            Effect.sync(() => {
              events.push(event)
            })
        }
      }))
      expect(error).toBe(failure)
      expect(events.every(Schema.is(RuntimeEvent))).toBe(true)
      if (kind === "tool-started" || kind === "tool-result") {
        expect(executions).toBe(kind === "tool-started" ? 0 : 1)
        expect(events.some((event) => event.kind === "tool-started")).toBe(kind === "tool-result")
        expect(events.filter((event) => event.kind === "tool-result")).toMatchObject([
          { callId: "test", result: { kind: "failure" } }
        ])
        expect(events.at(-1)).toMatchObject({ kind: "turn-ended", status: "failed" })
      } else if (kind === "assistant") {
        expect(events.filter((event) => event.kind === "assistant-committed")).toMatchObject([
          { status: "incomplete", reason: "failed", text: "output" }
        ])
        expect(events.at(-1)).toMatchObject({ kind: "turn-ended", status: "failed" })
      } else {
        expect(events.some((event) => event.kind === kind)).toBe(false)
        expect(events.at(-1)).toMatchObject({ kind: "turn-error", phase: kind === "turn-started" ? "start" : "end" })
      }
    }))))
}
