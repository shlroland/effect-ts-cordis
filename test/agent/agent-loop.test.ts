import { AgentLoop, Llm, type OutputDelta, Sessions, Tools, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"

const profileDir = join(import.meta.dir, "profile")
const selection = { provider: "test", model: "test-model" }

test("AgentLoop returns tool results with their call IDs and replays them on the next turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(Sessions)
    const llm = yield* launched.registry.get(Llm)
    const session = yield* sessions.open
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

test("a cancelled tool step leaves the session usable and closes its pending call on replay", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(Sessions)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* sessions.open
    const entered = yield* Deferred.make<void>()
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
            return [{ type: "tool-call", id: "pending", name: "wait", params: {} }]
          }
          expect(prompt.content[3]).toMatchObject({
            role: "tool",
            content: [{ id: "pending", isFailure: true, result: "Tool call did not complete" }]
          })
          return [{ type: "text", text: "Recovered." }]
        }),
      streamText: () => Stream.empty
    })
    yield* llm.registerProvider("test", () => Effect.succeed(model))
    const turn = yield* loop.runTurn({ ...selection, session, text: "Wait." }).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(turn)
    expect((yield* session.history).at(-1)).toEqual({ kind: "turn-failed" })
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue." })).toBe("Recovered.")
  })))
})

test("interrupting a model stream records the chunks already delivered and replays the partial reply", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(Sessions)
    const llm = yield* launched.registry.get(Llm)
    const session = yield* sessions.open
    const waiting = yield* Deferred.make<void>()
    const output: Array<OutputDelta> = []
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          expect(prompt.content[2]).toMatchObject({ role: "assistant", content: [{ text: "Partial reply" }] })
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
    const turn = yield* loop.runTurn({ ...selection, session, text: "Start." }).pipe(
      withOutput((delta) => {
        output.push(delta)
      }),
      Effect.forkChild
    )
    yield* Deferred.await(waiting)
    expect(output).toEqual([
      { type: "reasoning", text: "Considering" },
      { type: "text", text: "Partial " },
      { type: "text", text: "reply" }
    ])
    yield* Fiber.interrupt(turn)
    expect(yield* session.history).toEqual([
      { kind: "user", text: "Start." },
      {
        kind: "assistant",
        text: "Partial reply",
        content: [{ type: "reasoning", text: "Considering" }, { type: "text", text: "Partial reply" }],
        interrupted: true
      },
      { kind: "turn-failed" }
    ])
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue." })).toBe("Continued.")
  })))
})

test("the final model step cannot start a tool whose result would need another step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const sessions = yield* launched.registry.get(Sessions)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* sessions.open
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
  })))
})
