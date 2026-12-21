import {
  AgentLoop,
  AgentLoopError,
  type AgentLoopEvents,
  Agents,
  Llm,
  Model,
  type OutputDelta,
  SessionManager,
  SystemPrompt,
  type ToolEvents,
  Tools,
  TurnId,
  withOutput
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Events } from "@etsc/core"
import { layer } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, FileSystem, Queue, Schema, Scope, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { modelStream } from "./model-stream.ts"

const profileDir = join(import.meta.dir, "profile")
const selection = { model: Model.make({ providerId: "test", id: "test-model" }) }

test("AgentLoop sends the TOML persona around the registered system prompt sections", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(dir, "package.json"), "{}")
      yield* fs.writeFileString(
        join(dir, "profile.toml"),
        `
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"
[plugins.config]
personaPrefix = "Model {{model}} via {{provider}}."
systemPrompt = "Keep answers concise."
personaSuffix = "Session {{sessionId}}."

[[plugins]]
id = "session-persistence"
name = "@etsc/session-persistence"
`
      )

      const { launched } = yield* boot({ profileDir: dir, installAnchor: join(profileDir, "package.json") })
      const loop = yield* launched.registry.get(AgentLoop)
      const session = yield* (yield* launched.registry.get(SessionManager)).create
      const llm = yield* launched.registry.get(Llm)
      const systemPrompt = yield* launched.registry.get(SystemPrompt)
      yield* systemPrompt.register({ name: "workspace", order: 10, text: "Follow the workspace conventions." })
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          modelStream(Effect.sync(() => {
            expect(prompt.content[0]).toMatchObject({
              role: "system",
              content: [
                "Model test-model via test.",
                "Keep answers concise.",
                "Follow the workspace conventions.",
                `Session ${session.id}.`
              ].join("\n\n")
            })
            return [{ type: "text-delta", id: "reply", delta: "Ready." }]
          }))
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))

      expect(yield* loop.runTurn({ ...selection, session, text: "Hello." })).toBe("Ready.")
      expect(yield* systemPrompt.assemble().pipe(Effect.flip)).toMatchObject({
        _tag: "SystemPromptError",
        message: "personaPrefix: no value for variable {{model}}"
      })
    })).pipe(Effect.provide(layer))
  )
})

test("AgentLoop builds its next prompt from the retained history after a revert", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const llm = yield* launched.registry.get(Llm)
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt }) =>
        modelStream(Effect.sync(() => {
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
          return [{ type: "text-delta", id: "reply", delta: `Reply ${requests}` }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt, tools }) =>
        modelStream(Effect.sync(() => {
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
          return [{ type: "text-delta", id: "reply", delta: "The result is HELLO." }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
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

test("AgentLoop rejects a tool replaced during approval and offers its replacement on the next step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const checking = yield* Deferred.make<void>()
    const replaced = yield* Deferred.make<void>()
    const owner = yield* Scope.fork(yield* Effect.scope)
    const executed: Array<string> = []
    yield* Events.typed<ToolEvents>(launched.events).on(
      "etsc/tools/pre-execute",
      ({ turn }) =>
        turn?.callId === "old"
          ? Deferred.succeed(checking, undefined).pipe(Effect.andThen(Deferred.await(replaced)))
          : Effect.void
    )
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt, tools }) =>
        modelStream(Effect.sync(() => {
          expect(tools.map(({ name }) => name)).toEqual(["uppercase", "echo"])
          requests++
          if (requests === 1) {
            expect(tools[1]?.description).toBe("Original echo")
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
          return [{ type: "text-delta", id: "reply", delta: "Done." }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    const turn = yield* loop.runTurn({ ...selection, session, text: "Use echo." }).pipe(Effect.forkChild)
    yield* Deferred.await(checking)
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

for (const ending of ["cancelled", "failed"] as const) {
  test(`a ${ending} model stream settles admitted tools and replays their results`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir })
      const loop = yield* launched.registry.get(AgentLoop)
      const sessions = yield* launched.registry.get(SessionManager)
      const llm = yield* launched.registry.get(Llm)
      const tools = yield* launched.registry.get(Tools)
      const session = yield* sessions.create
      const entered = yield* Deferred.make<void>()
      const admitted = yield* Deferred.make<void>()
      const failStream = yield* Deferred.make<void>()
      let laterExecutions = 0
      yield* tools.register({
        name: "wait",
        description: "Block until cancelled",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      })
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          prompt.content.length === 2
            ? Stream.make(
              { type: "tool-call", id: "done", name: "uppercase", params: { text: "done" } },
              { type: "tool-call", id: "pending", name: "wait", params: {} },
              { type: "tool-call", id: "not-started", name: "later", params: {} }
            ).pipe(Stream.concat(Stream.fromEffect(
              Deferred.succeed(admitted, undefined).pipe(
                Effect.andThen(Deferred.await(failStream)),
                Effect.as({ type: "error", error: new Error("Model connection lost") } as const)
              )
            )))
            : modelStream(Effect.sync(() => {
              expect(prompt.content[3]).toMatchObject({
                role: "tool",
                content: [
                  { id: "done", isFailure: false, result: "DONE" },
                  { id: "pending", isFailure: true, result: expect.stringContaining("outcome unknown") },
                  { id: "not-started", isFailure: true, result: "Tool call did not start" }
                ]
              })
              return [{ type: "text-delta", id: "reply", delta: "Recovered." }]
            }))
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
      yield* tools.register({
        name: "later",
        description: "Runs after the wait tool",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () => Effect.sync(() => ++laterExecutions)
      })
      const turn = yield* loop.runTurn({ ...selection, session, text: "Wait." }).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Deferred.await(admitted)
      if (ending === "failed") {
        yield* Deferred.succeed(failStream, undefined)
        expect(yield* Effect.flip(Fiber.join(turn))).toMatchObject({ message: "Model connection lost" })
      } else {
        yield* Fiber.interrupt(turn)
      }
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
}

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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: ({ prompt }) =>
        prompt.content.length === 2
          ? Stream.make(
            { type: "reasoning-delta", id: "reasoning", delta: "Considering" },
            { type: "text-delta", id: "reply", delta: "Partial " },
            { type: "text-delta", id: "reply", delta: "reply" }
          ).pipe(
            Stream.concat(Stream.fromEffect(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))))
          )
          : modelStream(Effect.gen(function*() {
            expect(prompt.content[2]).toMatchObject({ role: "assistant", content: [{ text: "Partial reply" }] })
            yield* Deferred.succeed(nextStarted, undefined)
            yield* Deferred.await(releaseNext)
            return [{ type: "text-delta", id: "reply", delta: "Continued." }]
          }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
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
      { kind: "assistant", text: "Continued.", content: [{ type: "text", text: "Continued." }] },
      { kind: "turn-ended", turnId: nextTurn, status: "completed" }
    ])
  })))
})

test("finish-step continues past 16, respects explicit limits and leaves scope with its listener", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const llm = yield* launched.registry.get(Llm)
    const events = Events.typed<AgentLoopEvents>(launched.events)
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () => modelStream(Effect.sync(() => [{ type: "text-delta", id: "reply", delta: String(++requests) }]))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    const options = { ...selection, session, text: "Go" }
    yield* Effect.scoped(Effect.gen(function*() {
      yield* events.on(
        "etsc/agent/finish-step",
        ({ step }) => Effect.succeed(step < 17 ? { action: "continue" } : undefined)
      )
      yield* events.on("etsc/agent/finish-step", () => Effect.succeed({ action: "end" }))
      expect(yield* loop.runTurn(options)).toBe("17")
      expect(yield* loop.runTurn({ ...options, maxSteps: 1 })).toBe("18")
    }))
    yield* events.on("etsc/agent/finish-step", () => Effect.fail(new AgentLoopError({ message: "blocked" })))
    expect(yield* Effect.flip(loop.runTurn(options))).toMatchObject({ message: "blocked" })
    expect((yield* session.history).slice(-2)).toMatchObject([
      { kind: "assistant", text: "19" },
      { kind: "turn-failed" }
    ])
  })))
})

test("finish-step can end after committed tools and skips failed steps", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const loop = yield* launched.registry.get(AgentLoop)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const llm = yield* launched.registry.get(Llm)
    const tools = yield* launched.registry.get(Tools)
    yield* tools.register({
      name: "count",
      description: "Count",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.succeed(42)
    })
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () => modelStream(Effect.succeed([{ type: "tool-call", id: "one", name: "count", params: {} }]))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    let completed = 0
    yield* Events.typed<AgentLoopEvents>(launched.events).on(
      "etsc/agent/finish-step",
      Effect.fnUntraced(function*(step) {
        expect(step.hasToolCalls).toBe(true)
        expect((yield* step.session.history).some((entry) => entry.kind === "tool-result")).toBe(true)
        expect(++completed).toBe(1)
        return { action: "end" }
      })
    )
    const options = { ...selection, session, text: "Count" }
    expect(yield* loop.runTurn(options)).toBe("")
    yield* Effect.flip(loop.runTurn({ ...options, maxSteps: 1 }))
    expect(completed).toBe(1)
  })))
})

test("finish-step keeps steering open and combines continuation with pending input", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir })
    const agents = yield* launched.registry.get(Agents)
    const llm = yield* launched.registry.get(Llm)
    const agent = yield* agents.create(selection)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let requests = 0
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () =>
        modelStream(Effect.gen(function*() {
          if (++requests === 2) {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }
          return [{ type: "text-delta", id: "reply", delta: String(requests) }]
        }))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    yield* Events.typed<AgentLoopEvents>(launched.events).on(
      "etsc/agent/finish-step",
      ({ step }) => Effect.succeed(step <= 2 ? { action: "continue" } : undefined)
    )
    const first = yield* agent.submit("start")
    yield* Deferred.await(entered)
    const steering = yield* agent.steer("more")
    yield* Deferred.succeed(release, undefined)
    expect(yield* first.await).toBe("3")
    expect(yield* steering.await).toBe("3")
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
      generateText: () => Effect.die("Expected a streaming request"),
      streamText: () => modelStream(Effect.succeed([{ type: "tool-call", id: "excess", name: "count", params: {} }]))
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    const failure = yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Count.", maxSteps: 1 }))
    expect(failure).toMatchObject({ _tag: "AgentLoopError", message: "Turn reached its 1-step limit" })
    expect(executions).toBe(0)
    expect(yield* session.history).toEqual([{ kind: "user", text: "Count." }, { kind: "turn-failed" }])
    expect((yield* session.records).at(-1)?.data).toMatchObject({ kind: "turn-ended", status: "failed" })
  })))
})

test("parallel-safe tools overlap within the limit and exclusive calls preserve barriers", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir })
      const loop = yield* launched.registry.get(AgentLoop)
      const llm = yield* launched.registry.get(Llm)
      const tools = yield* launched.registry.get(Tools)
      const session = yield* (yield* launched.registry.get(SessionManager)).create
      const entered = yield* Queue.unbounded<string>()
      const release = yield* Deferred.make<void>()
      let active = 0
      let maxActive = 0
      let finished = 0
      let exclusiveFinished = false
      yield* tools.register({
        name: "parallel",
        description: "Work that can overlap",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ label: Schema.String })),
        parallelSafe: true,
        run: ({ label }) =>
          Effect.gen(function*() {
            if (label === "after") expect(exclusiveFinished).toBe(true)
            active++
            maxActive = Math.max(active, maxActive)
            if (label !== "fast" && label !== "after") {
              yield* Queue.offer(entered, label)
              yield* Deferred.await(release)
            }
            active--
            finished++
            return label
          })
      })
      yield* tools.register({
        name: "exclusive",
        description: "Work that requires an empty batch",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () =>
          Effect.sync(() => {
            expect(active).toBe(0)
            expect(finished).toBe(6)
            exclusiveFinished = true
            return "exclusive"
          })
      })
      const ids = ["slow", "fast", "a", "b", "c", "d", "exclusive", "after"]
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          modelStream(Effect.sync(() => {
            if (prompt.content.length === 2) {
              return ids.map((id) => ({
                type: "tool-call",
                id,
                name: id === "exclusive" ? "exclusive" : "parallel",
                params: id === "exclusive" ? {} : { label: id }
              }))
            }
            expect(prompt.content.at(-1)).toMatchObject({
              role: "tool",
              content: ids.map((id) => ({ id, result: id }))
            })
            return [{ type: "text-delta", id: "reply", delta: "Done." }]
          }))
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
      const turn = yield* loop.runTurn({ ...selection, session, text: "Run all." }).pipe(Effect.forkChild)
      yield* Queue.takeN(entered, 4)
      expect(exclusiveFinished).toBe(false)
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(turn)).toBe("Done.")
      expect(maxActive).toBe(4)
      expect((yield* session.history).filter((event) => event.kind === "tool-result").map(({ id }) => id)[0]).toBe(
        "fast"
      )
    })).pipe(Effect.timeout("3 seconds"))
  )
})
