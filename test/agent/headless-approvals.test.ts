import { type AgentEvent, attach, type Connection, type PendingApproval } from "@etsc/agent-headless"
import {
  Approval,
  type ApprovalRequest,
  Permission,
  PermissionEvents,
  permissionsPlugin
} from "@etsc/agent-permissions"
import {
  Agents,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  Tools,
  TurnId
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { modelStream } from "./model-stream.ts"

const selection = { model: Model.make({ providerId: "test", id: "test" }) }
const setup = Effect.fnUntraced(function*(resources: ReadonlyArray<string> = ["a"], timeoutMs: number = 60_000) {
  const app = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    runtime(),
    permissionsPlugin({ interactive: true, timeoutMs })
  ))
  yield* app.registry.get(Permission)
  const approval = yield* app.registry.get(Approval)
  const agents = yield* app.registry.get(Agents)
  const tools = yield* app.registry.get(Tools)
  const llm = yield* app.registry.get(Llm)
  const executed: Array<string> = []
  yield* tools.register({
    name: "probe",
    description: "Record access",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ resource: Schema.String })),
    parallelSafe: true,
    permission: { action: "read", resolve: ({ resource }) => Effect.succeed({ resource }) },
    run: ({ resource }) =>
      Effect.sync(() => {
        executed.push(resource)
        return resource
      })
  })
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming"),
    streamText: ({ prompt }) =>
      modelStream(Effect.succeed(
        prompt.content.at(-1)?.role === "tool"
          ? [{ type: "text-delta", id: "reply", delta: "Done" }]
          : resources.map((resource) => ({
            type: "tool-call" as const,
            id: resource,
            name: "probe",
            params: { resource }
          }))
      ))
  })
  yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
  const requests = yield* Queue.unbounded<ApprovalRequest>()
  yield* app.events.on(PermissionEvents.ApprovalRequested, (request) => Queue.offer(requests, request))
  return { agents, approval, executed, next: Queue.take(requests) }
})

const observe = Effect.fnUntraced(function*(connection: Connection) {
  const approvals = connection.approvals!
  const updates = yield* Queue.unbounded<ReadonlyArray<PendingApproval>>()
  const events: Array<AgentEvent> = []
  const reader = yield* Effect.forkScoped(Stream.runForEach(connection.events, (event) => {
    events.push(event)
    return event.kind === "approvals-changed"
      ? Effect.flatMap(approvals.pending, (pending) => Queue.offer(updates, pending))
      : Effect.void
  }))
  const waitFor = Effect.fnUntraced(function*(count: number) {
    let pending = yield* Queue.take(updates)
    while (pending.length !== count) pending = yield* Queue.take(updates)
    return pending
  })
  return { events, reader, next: Queue.take(updates), waitFor }
})

test("a trusted connection follows simultaneous approvals, session grants and rejection without blocking output", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, executed, next } = yield* setup(["a", "b"])
    const agent = yield* agents.create(selection)
    const plain = yield* attach(agent)
    expect(plain.approvals).toBeUndefined()
    const connection = yield* attach(agent, { approval })
    const approvals = connection.approvals!
    expect(approvals.initial).toEqual([])
    const host = yield* observe(connection)
    const first = yield* agent.submit("read")
    yield* next
    yield* next
    const pending = yield* host.waitFor(2)
    expect(pending).toHaveLength(2)
    const a = pending.find((request) => request.callId === "a")!
    const b = pending.find((request) => request.callId === "b")!
    expect(a).toMatchObject({
      sessionId: agent.id,
      turnId: first.id,
      step: 1,
      targets: [{ action: "read", resource: "a" }]
    })
    expect(executed).toEqual([])
    expect(yield* approvals.respond(a.id, "allow-session")).toBe(true)
    expect(yield* approvals.respond(a.id, "reject")).toBe(false)
    expect(yield* host.waitFor(1)).toEqual([b])
    expect(yield* approvals.respond(b.id, "reject")).toBe(true)
    expect(yield* first.await).toBe("Done")
    expect(yield* host.next).toEqual([])
    expect(executed).toEqual(["a"])
    const second = yield* agent.submit("repeat")
    const [again] = yield* host.waitFor(1)
    expect(again?.callId).toBe("b")
    expect(yield* approvals.respond(again!.id, "allow-once")).toBe(true)
    expect(yield* second.await).toBe("Done")
    expect(executed.toSorted()).toEqual(["a", "a", "b"])
    yield* agent.dispose
    yield* Fiber.join(host.reader)
    expect(host.events.filter((event) => event.kind === "tool-started" && event.turnId === TurnId.make(first.id)))
      .toMatchObject([{ callId: "a" }])
    const notifications = host.events.filter((event) => event.kind === "approvals-changed")
    expect(notifications.every((event) => Object.keys(event).length === 2 && event.sessionId === agent.id)).toBe(true)
    expect((yield* Stream.runCollect(plain.events)).some((event) => event.kind === "approvals-changed")).toBe(false)
    expect(JSON.stringify(yield* agent.session.records)).not.toContain(a.id)
  }))))

test("closing the first host preserves the request and reconnecting binds replies to that session", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, next, executed } = yield* setup()
    const agent = yield* agents.create(selection)
    const other = yield* agents.create(selection)
    const outsider = yield* attach(other, { approval })
    const scope = yield* Scope.fork(yield* Effect.scope)
    const first = yield* attach(agent, { approval }).pipe(Scope.provide(scope))
    const submission = yield* agent.submit("go")
    const request = yield* next
    yield* Scope.close(scope, Exit.void)
    expect(yield* first.approvals!.respond(request.id, "allow-once")).toBe(false)
    expect(yield* outsider.approvals!.pending).toEqual([])
    expect(yield* outsider.approvals!.respond(request.id, "allow-session")).toBe(false)
    expect(yield* outsider.approvals!.cancel(request.id)).toBe(false)
    const second = yield* attach(agent, { approval })
    const third = yield* attach(agent, { approval })
    expect(second.approvals!.initial).toMatchObject([request])
    expect(second.initial.pendingTools).toMatchObject([{ callId: "a", status: "queued" }])
    const replies = yield* Effect.all([
      second.approvals!.respond(request.id, "allow-once"),
      third.approvals!.respond(request.id, "allow-once")
    ], { concurrency: "unbounded" })
    expect(replies.filter(Boolean)).toHaveLength(1)
    expect(yield* submission.await).toBe("Done")
    expect(executed).toEqual(["a"])
    expect(yield* third.approvals!.pending).toEqual([])
    yield* other.dispose
    expect(yield* Stream.runCollect(outsider.events)).toEqual([])
  }))))

test("single-use approvals without turn metadata cannot grant a session and stale events refresh to empty", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, next } = yield* setup()
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent, { approval })
    const approvals = connection.approvals!
    const task = yield* Effect.forkChild(approval.request({
      sessionId: agent.id,
      tool: "skill",
      onceOnly: true,
      targets: [{ action: "skill", resource: "local" }]
    }))
    const request = yield* next
    expect(yield* approvals.pending).toMatchObject([request])
    expect(yield* approvals.respond(request.id, "allow-session")).toBe(false)
    expect(yield* approvals.cancel(request.id)).toBe(true)
    expect(yield* Fiber.join(task)).toBe("cancelled")
    const host = yield* observe(connection)
    expect(yield* host.next).toEqual([])
    expect(yield* approvals.respond(request.id, "allow-once")).toBe(false)
    yield* agent.dispose
    yield* Fiber.join(host.reader)
  }))))

test("a timeout clears the host's list, rejects late answers and lets the model continue", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, next, executed } = yield* setup(["a"], 75)
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent, { approval })
    const host = yield* observe(connection)
    const submission = yield* agent.submit("wait")
    const request = yield* next
    expect(yield* host.next).toMatchObject([request])
    expect(yield* submission.await).toBe("Done")
    expect(yield* host.next).toEqual([])
    expect(yield* connection.approvals!.respond(request.id, "allow-once")).toBe(false)
    expect(executed).toEqual([])
    yield* agent.dispose
    yield* Fiber.join(host.reader)
    expect(host.events.find((event) => event.kind === "tool-result")).toMatchObject({
      result: { kind: "failure", message: expect.stringContaining("timeout") }
    })
  }))))

test("cancel A while waiting for approval, then reject stale steering, moves and cancellation during B", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, next, executed } = yield* setup()
    const agent = yield* agents.create(selection)
    const connection = yield* attach(agent, { approval })
    const approvals = connection.approvals!
    const a = yield* agent.submit("A")
    const requestA = yield* next
    const turnA = TurnId.make(a.id)
    const late = agent.steer("only for A", { expectedTurnId: turnA })
    const b = yield* agent.submit("B")
    const queued = yield* agent.submit("next")
    const move = agent.inbox.move(queued.id, "next-step", { expectedTurnId: turnA })
    expect(yield* agent.cancelTurn(turnA)).toBe(true)
    const requestB = yield* next
    const turnB = TurnId.make(b.id)
    expect(requestB.turnId).toBe(turnB)
    expect(yield* approvals.pending).toMatchObject([requestB])
    expect(yield* approvals.respond(requestA.id, "allow-once")).toBe(false)
    expect(yield* Effect.flip(late)).toMatchObject({ _tag: "AgentError" })
    expect(yield* move).toBe(false)
    expect(yield* agent.cancelTurn(turnA)).toBe(false)
    expect(yield* agent.inbox.list).toMatchObject([{ id: queued.id, target: "next-turn" }])
    expect(yield* agent.inbox.move(queued.id, "next-step", { expectedTurnId: turnB })).toBe(true)
    expect(yield* agent.inbox.remove(queued.id)).toMatchObject({ target: "next-step" })
    expect(yield* Effect.flip(queued.await)).toMatchObject({ _tag: "AgentError" })
    const steer = yield* agent.steer("for B", { expectedTurnId: turnB })
    expect(yield* agent.inbox.update(steer.id, "updated")).toBe(true)
    expect(yield* agent.inbox.remove(b.id)).toBeUndefined()
    expect(yield* approvals.respond(requestB.id, "allow-session")).toBe(true)
    expect(yield* b.await).toBe("Done")
    expect(yield* steer.await).toBe("Done")
    expect(executed.length).toBeGreaterThan(0)
    const history = JSON.stringify(yield* agent.session.history)
    expect(history).toContain("updated")
    expect(history).not.toContain("only for A")
    expect(history).not.toContain("next")
  }))))

test("a request arriving after the initial pending read is signalled even before attach returns", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { agents, approval, next } = yield* setup()
    const agent = yield* agents.create(selection)
    const captured = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const connecting = yield* Effect.forkChild(attach(agent, {
      approval: {
        ...approval,
        pending: approval.pending.pipe(
          Effect.tap(() => Deferred.succeed(captured, undefined)),
          Effect.tap(() => Deferred.await(resume))
        )
      }
    }))
    yield* Deferred.await(captured)
    const submission = yield* agent.submit("go")
    const request = yield* next
    yield* Deferred.succeed(resume, undefined)
    const connection = yield* Fiber.join(connecting)
    expect(connection.approvals!.initial).toEqual([])
    const host = yield* observe(connection)
    expect(yield* host.next).toMatchObject([request])
    expect(yield* connection.approvals!.respond(request.id, "allow-once")).toBe(true)
    expect(yield* submission.await).toBe("Done")
    yield* agent.dispose
    yield* Fiber.join(host.reader)
  }))))
