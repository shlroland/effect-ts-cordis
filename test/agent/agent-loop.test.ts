import {
  AgentLoop,
  Agents,
  Llm,
  type OutputDelta,
  SessionManager,
  Tools,
  TurnId,
  withOutput
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"

const profileDir = join(import.meta.dir, "profile")
const selection = { provider: "test", model: "test-model" }

test("AgentLoop builds its next prompt from the retained history after a revert", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const llm = yield* launched.registry.get(Llm)
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          requests++
          if (requests === 2) return [{ type: "tool-call", id: "old", name: "uppercase", params: { text: "old" } }]
          if (requests === 3) {
            expect(prompt.content.at(-1)).toMatchObject({ role: "tool", content: [{ id: "old", result: "OLD" }] })
          }
          if (requests === 4) {
            expect(prompt.content.slice(1)).toMatchObject([
              { role: "user", content: [{ text: "Keep this." }] },
              { role: "assistant", content: [{ text: "Reply 1" }] },
              { role: "user", content: [{ text: "Replace it." }] }
            ])
            expect(prompt.content).toHaveLength(4)
          }
          return [{ type: "text", text: `Reply ${requests}` }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    yield* loop.runTurn({ ...selection, session, text: "Keep this." })
    const turnId = TurnId.make(randomUUID())
    yield* loop.runTurn({ ...selection, session, turnId, text: "Old turn." })
    const before = yield* session.records
    yield* session.revertBefore(turnId)
    expect(yield* loop.runTurn({ ...selection, session, text: "Replace it." })).toBe("Reply 4")
    expect(requests).toBe(4)
    expect((yield* session.records).slice(0, before.length)).toEqual([...before])
  })))
})

test("AgentLoop returns tool results with their call IDs and replays them on the next turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(SessionManager)
    const llm = yield* launched.registry.get(Llm)
    const session = yield* sessions.create
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: ({ prompt, tools }) =>
        Effect.sync(() => {
          expect(prompt.content[0]).toMatchObject({ role: "system", content: "You are a concise assistant." })
          expect(tools.map(({ name }) => name)).toEqual(["uppercase"])
          requests++
          if (requests === 1) {
            return [
              { type: "tool-call", id: "valid", name: "uppercase", params: { text: "hello" } },
              { type: "tool-call", id: "invalid", name: "uppercase", params: { text: 42 } }
            ]
          }
          expect(prompt.content[2]).toMatchObject({
            role: "assistant",
            content: [{ type: "tool-call", id: "valid" }, { type: "tool-call", id: "invalid" }]
          })
          expect(prompt.content[3]).toMatchObject({
            role: "tool",
            content: [
              { type: "tool-result", id: "valid", isFailure: false, result: "HELLO" },
              { type: "tool-result", id: "invalid", isFailure: true, result: expect.stringContaining("Invalid input") }
            ]
          })
          if (requests === 3) {
            expect(prompt.content[4]).toMatchObject({ role: "assistant", content: [{ text: "The result is HELLO." }] })
            expect(prompt.content[5]).toMatchObject({ role: "user", content: [{ text: "What was the result?" }] })
          }
          return [{ type: "text", text: "The result is HELLO." }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    expect(yield* loop.runTurn({ ...selection, session, text: "Uppercase hello." })).toBe("The result is HELLO.")
    expect(yield* loop.runTurn({ ...selection, session, text: "What was the result?" })).toBe("The result is HELLO.")
    expect(requests).toBe(3)
    expect(yield* session.history).toMatchObject([
      { kind: "user", text: "Uppercase hello." },
      { kind: "assistant", calls: [{ id: "valid" }, { id: "invalid" }] },
      { kind: "tool-result", id: "valid", result: { kind: "success", value: "HELLO" } },
      { kind: "tool-result", id: "invalid", result: { kind: "failure" } },
      { kind: "assistant", text: "The result is HELLO." },
      { kind: "user", text: "What was the result?" },
      { kind: "assistant", text: "The result is HELLO." }
    ])
  })))
})

test("AgentLoop rejects a replaced tool for the current step and offers its replacement on the next step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const generating = yield* Deferred.make<void>()
    const replaced = yield* Deferred.make<void>()
    const owner = yield* Scope.fork(yield* Effect.scope)
    const executed: Array<string> = []
    const register = (version: string) =>
      tools.register({
        name: "echo",
        description: `${version} echo`,
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ text: Schema.String })),
        run: ({ text }) =>
          Effect.sync(() => {
            const result = `${version}: ${text}`
            executed.push(result)
            return result
          })
      })
    yield* register("Original").pipe(Scope.provide(owner))

    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: ({ prompt, tools }) =>
        Effect.gen(function*() {
          expect(tools.map(({ name }) => name)).toEqual(["uppercase", "echo"])
          requests++
          if (requests === 1) {
            expect(tools[1]?.description).toBe("Original echo")
            yield* Deferred.succeed(generating, undefined)
            yield* Deferred.await(replaced)
            return [
              { type: "tool-call", id: "old", name: "echo", params: { text: "old input" } },
              { type: "tool-call", id: "other", name: "uppercase", params: { text: "other" } }
            ]
          }
          expect(tools[1]?.description).toBe("Replacement echo")
          if (requests === 2) {
            expect(prompt.content.at(-1)).toMatchObject({
              role: "tool",
              content: [
                { id: "old", isFailure: true, result: expect.stringContaining("no longer available") },
                { id: "other", isFailure: false, result: "OTHER" }
              ]
            })
            return [{ type: "tool-call", id: "new", name: "echo", params: { text: "new input" } }]
          }
          expect(prompt.content.at(-1)).toMatchObject({
            role: "tool",
            content: [{ id: "new", isFailure: false, result: "Replacement: new input" }]
          })
          return [{ type: "text", text: "Done." }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    const turn = yield* loop.runTurn({ ...selection, session, text: "Use echo." }).pipe(Effect.forkChild)
    yield* Deferred.await(generating)
    yield* Scope.close(owner, Exit.void)
    yield* register("Replacement")
    yield* Deferred.succeed(replaced, undefined)
    expect(yield* Fiber.join(turn)).toBe("Done.")
    expect(executed).toEqual(["Replacement: new input"])
    expect((yield* session.history).filter(({ kind }) => kind === "tool-result")).toMatchObject([
      { id: "old", name: "echo", result: { kind: "failure" } },
      { id: "other", name: "uppercase", result: { kind: "success", value: "OTHER" } },
      { id: "new", name: "echo", result: { kind: "success", value: "Replacement: new input" } }
    ])
  })))
})

test("a cancelled tool step records all results and replays them on the next turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(SessionManager)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* sessions.create
    const entered = yield* Deferred.make<void>()
    let laterExecutions = 0
    yield* tools.register({
      name: "wait",
      description: "Block until cancelled",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
    })
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          if (prompt.content.length === 2) {
            return [
              { type: "tool-call", id: "done", name: "uppercase", params: { text: "done" } },
              { type: "tool-call", id: "pending", name: "wait", params: {} },
              { type: "tool-call", id: "not-started", name: "later", params: {} }
            ]
          }
          expect(prompt.content[3]).toMatchObject({
            role: "tool",
            content: [
              { id: "done", isFailure: false, result: "DONE" },
              { id: "pending", isFailure: true, result: "Tool call did not complete" },
              { id: "not-started", isFailure: true, result: "Tool call did not complete" }
            ]
          })
          return [{ type: "text", text: "Recovered." }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    yield* tools.register({
      name: "later",
      description: "Runs after the wait tool",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++laterExecutions)
    })
    const turn = yield* loop.runTurn({ ...selection, session, text: "Wait." }).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(turn)
    expect((yield* session.history).slice(-4)).toMatchObject([
      { kind: "tool-result", id: "done", result: { kind: "success", value: "DONE" } },
      { kind: "tool-result", id: "pending", result: { kind: "failure" } },
      { kind: "tool-result", id: "not-started", result: { kind: "failure" } },
      { kind: "turn-failed" }
    ])
    expect(laterExecutions).toBe(0)
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue." })).toBe("Recovered.")
  })))
})

test("cancelling a turn records its partial reply and a late cancellation leaves the next turn running", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const waiting = yield* Deferred.make<void>()
    const nextStarted = yield* Deferred.make<void>()
    const releaseNext = yield* Deferred.make<void>()
    const output: Array<OutputDelta> = []
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          expect(prompt.content[2]).toMatchObject({ role: "assistant", content: [{ text: "Partial reply" }] })
          yield* Deferred.succeed(nextStarted, undefined)
          yield* Deferred.await(releaseNext)
          return [{ type: "text", text: "Continued." }]
        }),
      streamText: () =>
        Stream.make(
          { type: "reasoning-delta", id: "reasoning", delta: "Considering" },
          { type: "text-delta", id: "reply", delta: "Partial " },
          { type: "text-delta", id: "reply", delta: "reply" }
        ).pipe(
          Stream.concat(Stream.fromEffect(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))))
        )
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    const agent = yield* agents.create(selection)
    const turn = yield* agent.submit("Start.").pipe(
      withOutput((delta) => {
        output.push(delta)
      })
    )
    yield* Deferred.await(waiting)
    const activeTurn = yield* agent.activeTurn
    if (activeTurn === undefined) throw new Error("Expected an active turn")
    expect(output).toEqual([
      { type: "reasoning", text: "Considering" },
      { type: "text", text: "Partial " },
      { type: "text", text: "reply" }
    ])
    const next = yield* agent.submit("Continue.")
    const steering = yield* agent.steer("Never admitted.")
    expect(yield* agent.cancelTurn(TurnId.make(next.id))).toBe(false)
    expect(yield* agent.cancelTurn(activeTurn)).toBe(true)
    expect(Exit.hasInterrupts(yield* Effect.exit(turn.await))).toBe(true)
    expect(yield* Effect.flip(steering.await)).toMatchObject({ _tag: "AgentError" })
    expect((yield* agent.session.history).slice(0, 3)).toEqual([
      { kind: "user", text: "Start." },
      {
        kind: "assistant",
        text: "Partial reply",
        content: [{ type: "reasoning", text: "Considering" }, { type: "text", text: "Partial reply" }],
        interrupted: true
      },
      { kind: "turn-failed" }
    ])
    yield* Deferred.await(nextStarted)
    const nextTurn = yield* agent.activeTurn
    if (nextTurn === undefined) throw new Error("Expected the next turn to be active")
    expect(nextTurn).not.toEqual(activeTurn)
    expect(yield* agent.cancelTurn(activeTurn)).toBe(false)
    expect(yield* agent.activeTurn).toBe(nextTurn)
    yield* Deferred.succeed(releaseNext, undefined)
    expect(yield* next.await).toBe("Continued.")
    expect((yield* agent.session.records).map(({ data }) => data)).toEqual([
      { kind: "turn-started", turnId: activeTurn },
      { kind: "user", text: "Start." },
      {
        kind: "assistant",
        text: "Partial reply",
        content: [{ type: "reasoning", text: "Considering" }, { type: "text", text: "Partial reply" }],
        interrupted: true
      },
      { kind: "turn-ended", turnId: activeTurn, status: "interrupted" },
      { kind: "turn-started", turnId: nextTurn },
      { kind: "user", text: "Continue." },
      { kind: "assistant", text: "Continued." },
      { kind: "turn-ended", turnId: nextTurn, status: "completed" }
    ])
  })))
})

test("the final model step cannot start a tool whose result would need another step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(SessionManager)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* sessions.create
    let executions = 0
    yield* tools.register({
      name: "count",
      description: "Increment a counter",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++executions)
    })
    const model = yield* LanguageModel.make({
      generateText: () => Effect.succeed([{ type: "tool-call", id: "excess", name: "count", params: {} }]),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    const failure = yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Count.", maxSteps: 1 }))
    expect(failure).toMatchObject({ _tag: "AgentLoopError", message: "Turn reached its 1-step limit" })
    expect(executions).toBe(0)
    expect(yield* session.history).toEqual([{ kind: "user", text: "Count." }, { kind: "turn-failed" }])
    expect((yield* session.records).at(-1)?.data).toMatchObject({ kind: "turn-ended", status: "failed" })
  })))
})
