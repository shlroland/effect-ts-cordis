import {
  AgentEvents,
  AgentLoop,
  agentLoopPlugin,
  ContextMessages,
  HistorySegmentId,
  Llm,
  llmPlugin,
  type LlmRequest,
  Model,
  Provider,
  requestPrefix,
  type Session,
  SessionManager,
  sessionManagerPlugin,
  systemPromptPlugin,
  Tools,
  toolsPlugin,
  TurnId,
  withOutput
} from "@etsc/agent-runtime"
import {
  type CompactionOptions,
  ContextCompaction,
  contextCompactionPlugin,
  contextCompactionWithMeter,
  SummaryBudget
} from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import * as Uuid from "@etsc/shared/Uuid"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Schema, Scope, Stream } from "effect"
import { AiError, LanguageModel, type Prompt, type Response } from "effect/ai"
import { randomUUID } from "node:crypto"

function makeModel(options: {
  generateText: Parameters<typeof LanguageModel.make>[0]["generateText"]
  streamText?: Parameters<typeof LanguageModel.make>[0]["streamText"] | undefined
}) {
  return LanguageModel.make({
    generateText: options.generateText,
    streamText: options.streamText ?? ((request) =>
      Stream.unwrap(Effect.map(options.generateText(request), (parts) => {
        const frames: Array<Response.StreamPartEncoded> = parts.flatMap(
          (part, index): Array<Response.StreamPartEncoded> => {
            switch (part.type) {
              case "text":
                return [{ type: "text-delta", id: String(index), delta: part.text }]
              case "reasoning":
                return [{ type: "reasoning-delta", id: String(index), delta: part.text }]
              case "tool-call":
              case "finish":
                return [part]
              default:
                return []
            }
          }
        )
        if (!parts.some((part) => part.type === "finish")) {
          frames.push({ type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } })
        }
        return Stream.fromIterable(frames)
      })))
  })
}

const budget = { contextWindow: 100_000, outputReserve: 1000 }
const options = {
  provider: "summary",
  model: "test",
  summaryWindow: 4000,
  summaryOutputReserve: 300,
  maxSummaryTokens: 200,
  keepRecentTurns: 1
} satisfies CompactionOptions
const byteMeter = { unit: "bytes", estimate: (text: string) => Buffer.byteLength(text) } as const
const selection = { model: Model.make({ providerId: "main", id: "test" }) }
const summaryId = Provider.Id.make(options.provider)
const setup = Effect.fnUntraced(function*(overrides: Partial<CompactionOptions> = {}) {
  const launched = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    sessionManagerPlugin(),
    llmPlugin(),
    toolsPlugin(),
    systemPromptPlugin(),
    agentLoopPlugin(),
    contextCompactionPlugin({ ...options, ...overrides })
  ))
  return {
    events: launched.events,
    contexts: yield* launched.registry.get(ContextMessages),
    session: yield* (yield* launched.registry.get(SessionManager)).create,
    compact: yield* launched.registry.get(ContextCompaction),
    llm: yield* launched.registry.get(Llm),
    tools: yield* launched.registry.get(Tools),
    loop: yield* launched.registry.get(AgentLoop)
  }
})
const addTurn = Effect.fnUntraced(function*(session: Session, text: string) {
  const turnId = TurnId.make(randomUUID())
  yield* session.append({ kind: "turn-started", turnId })
  yield* session.append({ kind: "user", text })
  yield* session.append({ kind: "assistant", text: `Answer ${text}` })
  yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
  return turnId
})
const request: LlmRequest = { ...selection, prompt: "", tools: [] }
const summaryModel = (summary: string, onInput: (prompt: Prompt.Prompt) => void = () => {}) =>
  makeModel({
    generateText: ({ prompt }) =>
      Effect.sync(() => {
        onInput(prompt)
        return [{ type: "text", text: summary }, {
          type: "finish",
          reason: "stop",
          usage: { inputTokens: {}, outputTokens: {} }
        }]
      })
  })

test("one catalog supplies separate chat and summary limits for automatic chunking and merging", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({
      automatic: budget,
      provider: "main",
      model: "brief",
      summaryWindow: 20000,
      summaryMaxOutputTokens: 192,
      estimate: (text) => text.length
    })
    yield* addTurn(session, "A".repeat(1800))
    yield* addTurn(session, "Keep")
    const stages: Array<string> = []
    const summary = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          const size = prompt.content.map((message) =>
            message.role === "system" ?
              message.content :
              message.content.map((part) => part.type === "text" ? part.text : "").join("")
          ).join("\n").length
          expect(size).toBeLessThanOrEqual(1100)
          stages.push((yield* SummaryBudget)!.stage)
          return [{ type: "text", text: "Prior work" }, {
            type: "finish",
            reason: "stop",
            usage: { inputTokens: {}, outputTokens: {} }
          }]
        })
    })
    const main = yield* summaryModel("Done", (prompt) => expect(JSON.stringify(prompt)).toContain("Prior work"))
    const brief = Model.Id.make("brief")
    yield* llm.registerProvider(selection.model.providerId, (id, options) => {
      expect(options?.maxOutputTokens).toBe(id === brief ? 192 : 256)
      return Effect.succeed(id === brief ? summary : main)
    }, {
      models: [{ id: brief, maxInputTokens: 1100 }, { id: selection.model.id, contextWindow: 3000 }],
      supportsMaxOutputTokens: true
    })
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue", maxOutputTokens: 256 })).toBe("Done")
    expect(stages.filter((stage) => stage === "chunk").length).toBeGreaterThan(1)
    expect(stages.at(-1)).toBe("merge")
  })))
})

test("manual compaction checks both model budgets before sending any summary", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup()
    yield* addTurn(session, "A".repeat(1000))
    yield* addTurn(session, "Keep".repeat(100))
    const before = yield* session.records
    const models = [{ id: selection.model.id, maxInputTokens: 100 }]
    const unexpected = () => Effect.die("unexpected model call")
    yield* Effect.scoped(Effect.gen(function*() {
      yield* llm.registerProvider(selection.model.providerId, unexpected, { models })
      yield* llm.registerProvider(summaryId, unexpected)
      const failure = yield* Effect.flip(compact.compact(session, request, budget))
      expect(failure.message).toContain("exceed compaction target")
    }))
    yield* llm.registerProvider(summaryId, unexpected, { models: [{ id: selection.model.id, maxInputTokens: 1 }] })
    const failure = yield* Effect.flip(compact.compact(session, request, budget))
    expect(failure.message).toBe("Summary model has no input budget")
    expect(yield* session.records).toEqual(before)
  })))
})

test("manual compaction rejects an output cap above the reserve before spending a summary call", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup()
    yield* addTurn(session, "A".repeat(1000))
    yield* addTurn(session, "Keep")
    const before = yield* session.records
    const unexpected = () => Effect.die("unexpected model call")
    yield* llm.registerProvider(selection.model.providerId, unexpected, { supportsMaxOutputTokens: true })
    yield* llm.registerProvider(summaryId, unexpected)
    const failure = yield* Effect.flip(compact.compact(session, { ...request, maxOutputTokens: 1001 }, budget))
    expect(failure).toMatchObject({
      _tag: "SessionError",
      message: "maxOutputTokens 1001 exceeds the output reserve of 1000 for main/test"
    })
    expect(yield* session.records).toEqual(before)
  })))
})

test("a summary output cap above the token reserve fails during plugin activation", async () => {
  const failure = await Effect.runPromise(Effect.scoped(
    Effect.flip(setup({ summaryMaxOutputTokens: options.summaryOutputReserve + 1 }))
  ))
  expect(failure).toMatchObject({ _tag: "ChildFailed", status: "Failed" })
})

test("byte budgets ignore token caps on both providers", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm, compact } = yield* setup({
      ...byteMeter,
      automatic: { ...budget, outputReserve: 100 },
      summaryMaxOutputTokens: 512
    })
    const models = [{ id: selection.model.id, contextWindow: 1, maxInputTokens: 1 }]
    const main = yield* summaryModel("Done")
    const summary = yield* summaryModel("Brief")
    yield* llm.registerProvider(selection.model.providerId, (_, options) => {
      expect(options?.maxOutputTokens).toBe(256)
      return Effect.succeed(main)
    }, { models, supportsMaxOutputTokens: true })
    yield* llm.registerProvider(summaryId, (_, options) => {
      expect(options?.maxOutputTokens).toBe(512)
      return Effect.succeed(summary)
    }, { models, supportsMaxOutputTokens: true })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    expect(yield* compact.compact(session, request, budget)).toMatchObject({ kind: "committed" })
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue", maxOutputTokens: 256 })).toBe("Done")
  })))
})

test("manual compaction refuses a stale main catalog before spending a summary call", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup()
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const unexpected = () => Effect.die("unexpected provider call")
    const id = selection.model.providerId
    const expectedCatalog = yield* Effect.scoped(Effect.gen(function*() {
      yield* llm.registerProvider(id, unexpected)
      return yield* llm.listModels(id)
    }))
    yield* llm.registerProvider(id, unexpected)
    yield* llm.registerProvider(summaryId, unexpected)
    const failure = yield* Effect.flip(compact.compact(session, { ...request, expectedCatalog }, budget))
    expect(failure.message).toBe("Provider registration changed: main")
  })))
})

test("rebinding after the budget check stops dispatch, and the next turn reads the new limits", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop, events } = yield* setup({ automatic: budget })
    const owner = yield* Effect.scope
    const original = yield* Scope.fork(owner)
    const id = selection.model.providerId
    const unexpected = () => Effect.die("unexpected model call")
    yield* llm.registerProvider(id, unexpected).pipe(Scope.provide(original))
    yield* Effect.scoped(Effect.gen(function*() {
      yield* events.on(
        AgentEvents.PreStep,
        Effect.fnUntraced(function*(step) {
          yield* step.refreshRequest
          yield* Scope.close(original, Exit.void)
          yield* llm.registerProvider(id, unexpected, {
            models: [{ id: selection.model.id, contextWindow: 500 }]
          }).pipe(Scope.provide(owner), Effect.orDie)
        })
      )
      const failure = yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Hello" }))
      expect(failure).toMatchObject({ _tag: "LlmError", message: "Provider registration changed: main" })
      expect("reason" in failure && failure.reason).toBeFalsy()
    }))
    const next = yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Again" }))
    expect(next).toMatchObject({ _tag: "SessionError", message: "No input budget remains" })
  })))
})

for (const stage of ["direct", "chunk"] as const) {
  test(`rebinding the summary route during a ${stage} call prevents mixing providers or committing`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, llm, compact } = yield* setup()
      yield* addTurn(session, "A".repeat(stage === "chunk" ? 5000 : 500))
      yield* addTurn(session, "Keep")
      const before = yield* session.records
      const owner = yield* Effect.scope
      const registration = yield* Scope.fork(owner)
      const models = [{ id: selection.model.id, maxInputTokens: 1000 }]
      const original = yield* makeModel({
        generateText: () =>
          Effect.gen(function*() {
            expect((yield* SummaryBudget)?.stage).toBe(stage)
            yield* Scope.close(registration, Exit.void)
            yield* llm.registerProvider(summaryId, () => Effect.die("replacement invoked"), { models })
              .pipe(Scope.provide(owner), Effect.orDie)
            return [{ type: "text", text: "Old result" }, {
              type: "finish",
              reason: "stop",
              usage: { inputTokens: {}, outputTokens: {} }
            }]
          })
      })
      yield* llm.registerProvider(summaryId, () => Effect.succeed(original), { models }).pipe(
        Scope.provide(registration)
      )
      const error = yield* Effect.flip(compact.compact(session, request, budget))
      expect(error.message).toContain("Provider registration changed: summary")
      expect(yield* session.records).toEqual(before)
    })))
  })
}

test("a failed attempt cannot recover through a replacement provider", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({ automatic: budget })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const owner = yield* Effect.scope
    const registration = yield* Scope.fork(owner)
    const route = selection.model.providerId
    const unexpected = () => Effect.die("unexpected retry or summary")
    yield* llm.registerProvider(summaryId, unexpected)
    const original = yield* makeModel({
      generateText: () =>
        Effect.gen(function*() {
          yield* Scope.close(registration, Exit.void)
          yield* llm.registerProvider(route, unexpected).pipe(Scope.provide(owner), Effect.orDie)
          return yield* new AiError.AiError({
            module: "test",
            method: "generateText",
            reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
          })
        })
    })
    yield* llm.registerProvider(route, () => Effect.succeed(original)).pipe(Scope.provide(registration))
    const error = yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Continue" }))
    expect(error).toMatchObject({ _tag: "LlmError", message: "Provider registration changed: main" })
  })))
})

test("a shared meter controls the automatic request budget without a second registration", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const launched = yield* App.launch(Plugin.mergeAll(
      memorySessionPersistencePlugin(),
      sessionManagerPlugin(),
      llmPlugin(),
      toolsPlugin(),
      systemPromptPlugin(),
      agentLoopPlugin(),
      tokenMeterPlugin({ estimate: (text) => text.includes("expensive") ? 3000 : text.length }),
      contextCompactionWithMeter({ ...options, automatic: { contextWindow: 2000, outputReserve: 200 } })
    ))
    const meter = yield* launched.registry.get(TokenMeter)
    const session = yield* (yield* launched.registry.get(SessionManager)).create
    const llm = yield* launched.registry.get(Llm)
    const loop = yield* launched.registry.get(AgentLoop)
    const contexts = yield* launched.registry.get(ContextMessages)
    yield* contexts.register({
      name: "budget-probe",
      order: 0,
      prepare: Effect.fnUntraced(function*({ budget }) {
        expect(budget?.capacity).toEqual({
          unit: "tokens",
          contextWindow: 2000,
          outputReserve: 200,
          safetyMargin: 100,
          available: 1700
        })
        expect(yield* budget!.estimateText("expensive")).toBe(3000)
        return new Map()
      })
    })
    const replies: Array<Prompt.Prompt> = []
    const main = yield* summaryModel("Done", (prompt) => replies.push(prompt))
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect((yield* meter.measure({ ...selection, prompt: "expensive" })).total).toBe(3000)
    expect(yield* loop.runTurn({ ...selection, session, text: "normal" })).toBe("Done")
    expect(yield* Effect.flip(loop.runTurn({ ...selection, session, text: "expensive" }))).toMatchObject({
      reason: "context-overflow"
    })
    expect(replies).toHaveLength(1)
  })))
})

test("a custom estimator failure during summary validation preserves history and releases the turn", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup({
      estimate: (text) => {
        if (text === "Bad summary") throw new Error("Cannot count this text")
        return text.length
      }
    })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const before = yield* session.records
    yield* Effect.scoped(Effect.gen(function*() {
      const bad = yield* summaryModel("Bad summary")
      yield* llm.registerProvider(summaryId, () => Effect.succeed(bad))
      expect(yield* Effect.flip(compact.compact(session, request, budget))).toMatchObject({ _tag: "SessionError" })
    }))
    expect(yield* session.records).toEqual(before)
    const good = yield* summaryModel("Good summary")
    yield* llm.registerProvider(summaryId, () => Effect.succeed(good))
    expect(yield* compact.compact(session, request, budget)).toMatchObject({
      kind: "committed",
      commit: { summary: "Good summary" }
    })
  })))
})

test("manual compaction merges old summaries, retains raw history, drives model requests and respects rollback", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm, loop } = yield* setup()
    const seen: Array<string> = []
    const model = yield* summaryModel("Retained goal and decisions", (p) => seen.push(JSON.stringify(p)))
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    yield* session.enqueueContext({ source: "notice", text: "Remember this", metadata: { id: "local-only" } })
    yield* session.commitContext([{ kind: "context", source: "local", text: "Project rule" }], { drain: true })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "B".repeat(500))
    const raw = yield* session.history
    expect((yield* compact.compact(session, request, budget)).kind).toBe("committed")
    expect(seen[0]).toContain("Project rule")
    expect(seen[0]).toContain("Remember this")
    expect(seen[0]).not.toContain("local-only")
    expect(yield* session.history).toEqual(raw)
    expect(yield* session.contextHistory).toHaveLength(3)
    yield* addTurn(session, "C".repeat(500))
    expect((yield* compact.compact(session, request, budget)).kind).toBe("committed")
    expect(seen.at(-1)).toContain("Retained goal and decisions")
    expect(yield* session.contextHistory).toHaveLength(3)
    const next = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          const text = JSON.stringify(prompt)
          expect(text).toContain("history-summary")
          expect(text).not.toContain("A".repeat(100))
          expect(text).not.toContain("B".repeat(100))
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(next))
    const last = TurnId.make(randomUUID())
    yield* loop.runTurn({ ...selection, session, text: "Continue", turnId: last })
    yield* session.revertBefore(last)
    expect(yield* session.contextHistory).toHaveLength(3)
    const c = (yield* session.currentRecords).findLast((r) =>
      r.type === "plugin:etsc/session-event" && typeof r.data === "object" && r.data !== null && "kind" in r.data &&
      r.data.kind === "turn-started"
    )
    expect(c).toBeDefined()
  })))
})

test("summary requests omit provider metadata even when only partial usage was reported", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm, loop } = yield* setup({ keepRecentTurns: 0 })
    const main = yield* makeModel({
      generateText: () =>
        Effect.succeed([
          { type: "text", text: "Original answer" },
          { type: "finish", reason: "stop", usage: { inputTokens: { total: -1 }, outputTokens: { reasoning: 0 } } }
        ])
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    yield* loop.runTurn({ ...selection, session, text: "A".repeat(500) })
    expect((yield* session.history).at(-1)).toMatchObject({
      usage: { inputTokens: {}, outputTokens: { reasoning: 0 } }
    })
    const summary = yield* summaryModel("Goal", (prompt) => {
      const input = JSON.stringify(prompt)
      expect(input).toContain("Original answer")
      expect(input).not.toContain("outputTokens")
      expect(input).not.toContain("digest")
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    expect((yield* compact.compact(session, request, budget)).kind).toBe("committed")
  })))
})

test("oversized history uses bounded fragments and commits only one summary", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup(byteMeter)
    let calls = 0
    const model = yield* summaryModel("Goal preserved", (prompt) => {
      calls++
      const text = prompt.content.map((m) =>
        m.role === "system"
          ? m.content :
          m.content.map((part) => part.type === "text" ? part.text : "").join("\n")
      ).join("\n")
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(3500)
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    yield* addTurn(session, "Large historical result. ".repeat(600))
    yield* addTurn(session, "Keep")
    expect((yield* compact.compact(session, request, budget)).kind).toBe("committed")
    expect(calls).toBeGreaterThan(2)
    expect((yield* session.records).filter((r) => r.type === "plugin:etsc/context-compaction")).toHaveLength(1)
    expect(JSON.stringify(yield* session.contextHistory)).toContain("Keep")
  })))
})

test("a short cumulative summary reaches the merge intact without a separate compression call", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup({ ...byteMeter, keepRecentTurns: 0, maxCalls: 3 })
    const previous = "JOB-1234 " + "keep ".repeat(20).trim()
    const calls: Array<{ stage: string; prior: boolean }> = []
    let failMerge = true
    const model = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          const budget = yield* SummaryBudget
          if (!budget) return yield* Effect.die("Expected a summary request")
          const input = JSON.stringify(prompt)
          calls.push({ stage: budget.stage, prior: input.includes(previous) })
          if (budget.stage === "merge") {
            expect(input.split(previous)).toHaveLength(2)
            expect(input.split("New facts")).toHaveLength(3)
          }
          const text = budget.stage === "chunk"
            ? "New facts"
            : budget.stage === "merge"
            ? "JOB-1234 New facts"
            : previous
          return [
            { type: "text", text },
            {
              type: "finish",
              reason: failMerge && budget.stage === "merge" ? "length" : "stop",
              usage: { inputTokens: {}, outputTokens: {} }
            }
          ]
        })
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    yield* addTurn(session, "A".repeat(300))
    expect((yield* compact.compact(session, request, budget)).kind).toBe("committed")
    yield* addTurn(session, "B".repeat(2200))
    const before = yield* session.records
    const error = yield* Effect.flip(compact.compact(session, request, budget))
    expect(error.message).toContain("length")
    expect(yield* session.records).toEqual(before)
    failMerge = false
    calls.length = 0
    expect(yield* compact.compact(session, request, budget)).toMatchObject({
      kind: "committed",
      commit: { summary: "JOB-1234 New facts" }
    })
    expect(calls).toEqual([
      { stage: "chunk", prior: false },
      { stage: "chunk", prior: false },
      { stage: "merge", prior: true }
    ])
  })))
})

test("busy and stale compaction do not publish partial summaries", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup()
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    expect(yield* session.turns.withPermit(compact.compact(session, request, budget)).pipe(Effect.flip)).toMatchObject({
      message: "SessionBusy"
    })
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const model = yield* makeModel({
      generateText: () =>
        Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return [{ type: "text", text: "Summary" }, {
            type: "finish",
            reason: "stop",
            usage: { inputTokens: {}, outputTokens: {} }
          }]
        })
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    const fiber = yield* compact.compact(session, request, budget).pipe(Effect.result, Effect.forkChild)
    yield* Deferred.await(entered)
    yield* session.append({ kind: "user", text: "Concurrent append" })
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(fiber)).toMatchObject({
      _tag: "Failure",
      failure: { message: "Stale compaction snapshot" }
    })
    expect((yield* session.records).filter((r) => r.type === "plugin:etsc/context-compaction")).toHaveLength(0)
  })))
})

test("overflow recovery retries the same step once without duplicating the input", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({ automatic: budget })
    const model = yield* summaryModel("Previous work")
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "B")
    let calls = 0
    let retryPrompt: Prompt.Prompt | undefined
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          calls++
          if (calls === 1) {
            return yield* new AiError.AiError({
              module: "test",
              method: "generateText",
              reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
            })
          }
          expect(JSON.stringify(prompt)).toContain("Previous work")
          retryPrompt = prompt
          return [{ type: "text", text: "Recovered" }, {
            type: "finish",
            reason: "stop",
            usage: { inputTokens: { total: 42 }, outputTokens: {} }
          }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe(
      "Recovered"
    )
    expect(calls).toBe(2)
    const prefix = yield* requestPrefix({ ...selection, prompt: retryPrompt! })
    expect(prefix).toBeDefined()
    expect((yield* session.history).at(-1)).toMatchObject({
      kind: "assistant",
      usage: { ...prefix, inputTokens: { total: 42 }, outputTokens: {} }
    })
    expect((yield* session.history).filter((e) => e.kind === "user" && e.text === "Continue")).toHaveLength(1)
  })))
})

for (const trigger of ["proactive", "overflow"] as const) {
  test(`automatic ${trigger} compaction checks refreshed context before persisting optional updates`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, contexts, llm, loop } = yield* setup({
        automatic: { contextWindow: 5000, outputReserve: 0, safetyMargin: 0 },
        summaryWindow: 16000
      })
      yield* addTurn(session, "old".repeat(trigger === "proactive" ? 4000 : 100))
      yield* addTurn(session, "Keep")
      yield* contexts.register({
        name: "catalog",
        order: 1,
        plan: ({ history }) => {
          const changed = history.some((event) => event.kind === "user" && event.text.startsWith("<history-summary>"))
          const entries = changed ? new Map([["b", "Deferred " + "X".repeat(24000)]]) : new Map([["a", "Catalog A"]])
          return Effect.succeed({ eligible: new Set(entries.keys()), entries })
        }
      })
      let summaries = 0
      const summary = yield* summaryModel("Earlier work", () => {
        summaries++
      })
      yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
      let calls = 0
      const main = yield* makeModel({
        generateText: ({ prompt }) =>
          Effect.gen(function*() {
            calls++
            if (trigger === "overflow" && calls === 1) {
              return yield* new AiError.AiError({
                module: "test",
                method: "generateText",
                reason: new AiError.InvalidRequestError({
                  metadata: { test: { errorCode: "context_length_exceeded" } }
                })
              })
            }
            expect(JSON.stringify(prompt)).toContain("Earlier work")
            expect(JSON.stringify(prompt)).toContain("no longer applies")
            expect(JSON.stringify(prompt)).not.toContain("Deferred")
            return [{ type: "text", text: "Done" }]
          })
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
      expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Done")
      expect(summaries).toBe(1)
      expect(calls).toBe(trigger === "proactive" ? 1 : 2)
      const messages = (yield* session.history).filter((event) => event.kind === "context")
      expect(messages.map(({ text }) => text)).toEqual(["Catalog A", "Context for \"a\" no longer applies."])
    })))
  })
}

test("cancellation releases the turn permit and leaves the original context", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm } = yield* setup()
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const before = yield* session.contextHistory
    const entered = yield* Deferred.make<void>()
    const model = yield* makeModel({
      generateText: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    const fiber = yield* compact.compact(session, request, budget).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(fiber)
    expect(yield* session.contextHistory).toEqual(before)
    expect(yield* session.turns.withPermitsIfAvailable(1)(Effect.succeed("free"))).toMatchObject({ value: "free" })
  })))
})

for (const scenario of ["empty", "length", "call-limit", "no-shrink"] as const) {
  test(`failed ${scenario} summarization leaves the source untouched`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, compact, llm } = yield* setup(scenario === "call-limit" ? { maxCalls: 1 } : {})
      yield* addTurn(session, "A".repeat(scenario === "call-limit" ? 10_000 : 500))
      yield* addTurn(session, "Keep")
      const before = yield* session.records
      const model = yield* makeModel({
        generateText: ({ prompt }) =>
          Effect.succeed([
            {
              type: "text",
              text: scenario === "empty" ? "" : scenario === "no-shrink" ? JSON.stringify(prompt) : "Summary"
            },
            {
              type: "finish",
              reason: scenario === "length" ? "length" : "stop",
              usage: { inputTokens: {}, outputTokens: {} }
            }
          ])
      })
      yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
      expect(yield* compact.compact(session, request, budget).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })
      expect(yield* session.records).toEqual(before)
    })))
  })
}

test("core commit is idempotent and rejects unsafe boundaries and stale snapshots", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session } = yield* setup()
    const a = yield* addTurn(session, "A".repeat(500))
    const state = yield* session.historyState
    const source = { sessionId: session.id, segmentId: state.currentSegmentId, nextSeq: state.nextSeq }
    const commit = session.commitCompaction
    if (commit === undefined) throw new Error("Native commit missing")
    const entry = { version: 1 as const, operationId: randomUUID(), coversThrough: 3, summary: "A" }
    yield* commit(source, entry)
    yield* commit(source, entry)
    expect((yield* session.records).filter((r) => r.type === "plugin:etsc/context-compaction")).toHaveLength(1)
    expect(yield* commit(source, { ...entry, summary: "Conflict" }).pipe(Effect.flip)).toMatchObject({
      message: "Compaction operation conflict"
    })
    expect(yield* commit(source, { ...entry, operationId: randomUUID() }).pipe(Effect.flip)).toMatchObject({
      message: "Stale compaction snapshot"
    })
    yield* session.revertBefore(a)
    expect(yield* session.contextHistory).toEqual([])
    expect(yield* session.records).toHaveLength(5)
  })))
})

for (const scenario of ["overflow-again", "output-limit", "streamed-overflow"] as const) {
  test(`automatic recovery stops for ${scenario}`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, llm, loop } = yield* setup({ automatic: budget })
      yield* addTurn(session, "A".repeat(500))
      yield* addTurn(session, "Keep")
      let summaries = 0
      const model = yield* summaryModel("Old work", () => summaries++)
      yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
      let requests = 0
      const overflow = new AiError.AiError({
        module: "test",
        method: "generateText",
        reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
      })
      const main = yield* makeModel({
        generateText: () =>
          Effect.gen(function*() {
            requests++
            if (scenario === "output-limit") {
              return [{ type: "text", text: "Partial" }, {
                type: "finish",
                reason: "length",
                usage: { inputTokens: {}, outputTokens: {} }
              }]
            }
            return yield* overflow
          }),
        streamText: scenario !== "streamed-overflow" ?
          undefined :
          () => Stream.make({ type: "text-delta", id: "x", delta: "Visible" }, { type: "error", error: overflow })
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
      const run = loop.runTurn({ ...selection, session, text: "Continue" })
      const output: Array<string> = []
      const failure = yield* (scenario === "streamed-overflow"
        ? run.pipe(withOutput((delta) => output.push(delta.text)))
        : run)
        .pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "LlmError",
        reason: scenario === "output-limit" ? "output-limit" : "context-overflow"
      })
      expect(summaries).toBe(scenario === "overflow-again" ? 1 : 0)
      expect(requests).toBe(scenario === "overflow-again" ? 2 : scenario === "output-limit" ? 1 : 0)
      if (scenario === "streamed-overflow") expect(output).toEqual(["Visible"])
    })))
  })
}

test("overflow after tool execution retries only the model step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop, tools } = yield* setup({ automatic: budget })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const model = yield* summaryModel("Old work")
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    let executions = 0
    yield* tools.register({
      name: "count",
      description: "Count",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++executions)
    })
    let requests = 0
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          requests++
          if (requests === 1) return [{ type: "tool-call", id: "count-1", name: "count", params: {} }]
          if (requests === 2) {
            return yield* new AiError.AiError({
              module: "test",
              method: "generateText",
              reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
            })
          }
          expect(prompt.content.at(-1)).toMatchObject({ role: "tool", content: [{ id: "count-1", result: 1 }] })
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Count once" })).toBe(
      "Done"
    )
    expect(executions).toBe(1)
    expect(requests).toBe(3)
    expect((yield* session.history).filter((e) => e.kind === "user" && e.text === "Count once")).toHaveLength(1)
  })))
})

test("proactive compaction consumes the step's recovery allowance", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({ automatic: { contextWindow: 2000, outputReserve: 200 } })
    yield* addTurn(session, "A".repeat(4000))
    yield* addTurn(session, "Keep")
    const model = yield* summaryModel("Old work")
    yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
    let requests = 0
    const main = yield* makeModel({
      generateText: () =>
        Effect.gen(function*() {
          requests++
          return yield* new AiError.AiError({
            module: "test",
            method: "generateText",
            reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
          })
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    yield* loop.runTurn({ ...selection, session, text: "Continue" }).pipe(Effect.flip)
    expect(requests).toBe(1)
    expect((yield* session.records).filter((r) => r.type === "plugin:etsc/context-compaction")).toHaveLength(1)
  })))
})

test("session, turn and compaction IDs use the injected UUID service", async () => {
  const sessionId = "00000000-0000-4000-8000-000000000001"
  const segmentId = HistorySegmentId.make("00000000-0000-4000-8000-000000000002")
  const turnId = "00000000-0000-4000-8000-000000000003"
  const operationId = "00000000-0000-4000-8000-000000000004"
  const ids = [sessionId, segmentId, turnId, operationId]
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { session, compact, llm, loop } = yield* setup()
      expect(session.id).toBe(sessionId)
      expect((yield* session.historyState).currentSegmentId).toBe(segmentId)
      const summary = yield* summaryModel("Old work")
      yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(summary))
      yield* addTurn(session, "A".repeat(500))
      yield* loop.runTurn({ ...selection, session, text: "Keep" })
      expect((yield* session.records).findLast((record) => record.type === "plugin:etsc/session-event")?.data)
        .toMatchObject({ turnId })
      expect(yield* compact.compact(session, request, budget)).toMatchObject({
        kind: "committed",
        commit: { operationId }
      })
      expect(ids).toHaveLength(0)
    })).pipe(Effect.provideService(Uuid.Uuid, {
      v4: Effect.sync(() => {
        const id = ids.shift()
        if (id === undefined) throw new Error("Unexpected UUID request")
        return id
      })
    }))
  )
})

test("overflow after admitting a streamed tool call never retries that step", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop, tools } = yield* setup({ automatic: budget })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    let summaries = 0
    const summary = yield* summaryModel("Old work", () => summaries++)
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    const executed = yield* Deferred.make<void>()
    let executions = 0
    yield* tools.register({
      name: "count",
      description: "Count once",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () =>
        Effect.gen(function*() {
          executions++
          yield* Deferred.succeed(executed, undefined)
          return executions
        })
    })
    let requests = 0
    const overflow = new AiError.AiError({
      module: "test",
      method: "streamText",
      reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
    })
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("AgentLoop must stream"),
      streamText: () => {
        requests++
        return Stream.make({ type: "tool-call", id: "count-1", name: "count", params: {} }).pipe(
          Stream.concat(Stream.fromEffect(Deferred.await(executed)).pipe(Stream.flatMap(() => Stream.fail(overflow))))
        )
      }
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
    yield* loop.runTurn({ ...selection, session, text: "Count" }).pipe(Effect.flip)
    expect(executions).toBe(1)
    expect(requests).toBe(1)
    expect(summaries).toBe(0)
  })))
})

test("low reported usage avoids premature compaction until rollback changes the segment", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({
      keepRecentTurns: 0,
      automatic: { contextWindow: 3200, outputReserve: 200, safetyMargin: 0 }
    })
    let summaries = 0
    const summary = yield* summaryModel("Old goal", () => summaries++)
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    const prompts: Array<string> = []
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          prompts.push(JSON.stringify(prompt))
          return [
            { type: "text", text: "Done" },
            { type: "finish", reason: "stop", usage: { inputTokens: { total: 100 }, outputTokens: {} } }
          ]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    const turnId = TurnId.make(randomUUID())
    const next = { ...selection, session, text: "B".repeat(4400) }
    yield* loop.runTurn({ ...selection, session, text: "A".repeat(7200) })
    yield* loop.runTurn({ ...next, turnId })
    expect(summaries).toBe(0)
    expect(prompts[1]).toContain("A".repeat(7200))
    yield* session.revertBefore(turnId)
    yield* loop.runTurn(next)
    expect(summaries).toBe(1)
    expect(prompts[2]).toContain("Old goal")
    expect(prompts[2]).not.toContain("A".repeat(7200))
    expect((yield* session.history).filter((event) => event.kind === "assistant")).toHaveLength(2)
  })))
})

for (const timing of ["before", "after"] as const) {
  test(`a tool result committed ${timing} finish counts toward the same proactive threshold`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const increments: Array<string> = []
      const { session, llm, loop, tools } = yield* setup({
        keepRecentTurns: 0,
        automatic: { contextWindow: 10200, outputReserve: 200, safetyMargin: 0 },
        estimate: (text) => {
          if (text.startsWith("\nassistant: ")) increments.push(text)
          return text.length
        }
      })
      yield* addTurn(session, "A".repeat(500))
      const written = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const tracked: Session = {
        ...session,
        append: (event, notify) =>
          session.append(event, notify).pipe(
            Effect.tap(() => event.kind === "tool-result" ? Deferred.succeed(written, undefined) : Effect.void)
          )
      }
      let executions = 0
      yield* tools.register({
        name: "sample",
        description: "Sample",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () =>
          Effect.gen(function*() {
            executions++
            if (timing === "after") yield* Deferred.await(release)
            return "X".repeat(1500)
          })
      })
      let summaries = 0
      const summary = yield* summaryModel("Old goal", () => summaries++)
      yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
      let requests = 0
      const main = yield* makeModel({
        generateText: () => Effect.die("Expected streaming"),
        streamText: ({ prompt }) => {
          if (++requests === 1) {
            return Stream.make({ type: "tool-call", name: "sample", id: "one", params: {} }).pipe(
              Stream.concat(
                Stream.fromEffect(timing === "before" ? Deferred.await(written) : Effect.void).pipe(Stream.drain)
              ),
              Stream.concat(Stream.make({
                type: "finish",
                reason: "tool-calls",
                usage: { inputTokens: { total: 8000 }, outputTokens: {} }
              })),
              Stream.concat(Stream.fromEffect(Deferred.succeed(release, undefined)).pipe(Stream.drain))
            )
          }
          expect(JSON.stringify(prompt)).toContain("Old goal")
          expect(prompt.content.at(-1)).toMatchObject({
            role: "tool",
            content: [{ id: "one", result: "X".repeat(1500) }]
          })
          return Stream.make(
            { type: "text-delta", id: "reply", delta: "Done" },
            { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
          )
        }
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
      expect(yield* loop.runTurn({ ...selection, session: tracked, text: "Sample once" })).toBe("Done")
      expect({ executions, requests, summaries }).toEqual({ executions: 1, requests: 2, summaries: 1 })
      expect(increments).toHaveLength(1)
      expect(increments[0]).toContain("X".repeat(1500))
      expect(increments[0]).not.toContain("Sample once")
      expect((yield* session.history).filter((event) => event.kind === "tool-result")).toHaveLength(1)
    })))
  })
}

test("skipping compaction preserves the measured prefix when rechecking the hard limit", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({ automatic: budget })
    let requests = 0
    const main = yield* makeModel({
      generateText: () =>
        Effect.sync(() => {
          requests++
          return [
            { type: "text", text: "Done" },
            { type: "finish", reason: "stop", usage: { inputTokens: { total: 94000 }, outputTokens: {} } }
          ]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    yield* loop.runTurn({ ...selection, session, text: "First" })
    expect(yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Next" }))).toMatchObject({
      reason: "context-overflow",
      message: "Context remains over budget"
    })
    expect(requests).toBe(1)
  })))
})

test("a failed stream's finish report cannot become the retry's usage", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, llm, loop } = yield* setup({ automatic: budget })
    yield* addTurn(session, "A".repeat(500))
    yield* addTurn(session, "Keep")
    const summary = yield* summaryModel("Old goal")
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    const overflow = new AiError.AiError({
      module: "test",
      method: "streamText",
      reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
    })
    let requests = 0
    const main = yield* makeModel({
      generateText: () => Effect.die("Expected streaming"),
      streamText: () =>
        ++requests === 1
          ? Stream.make({ type: "finish", reason: "stop", usage: { inputTokens: { total: 123 }, outputTokens: {} } })
            .pipe(
              Stream.concat(Stream.fail(overflow))
            )
          : Stream.make(
            { type: "text-delta", id: "reply", delta: "Recovered" },
            { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
          )
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Recovered")
    expect(requests).toBe(2)
    expect((yield* session.history).at(-1)).not.toHaveProperty("usage")
  })))
})

const toolTurn = Effect.fnUntraced(function*(session: Session, value: string) {
  const turnId = TurnId.make(randomUUID())
  yield* session.append({ kind: "turn-started", turnId })
  yield* session.append({ kind: "user", text: "run" })
  yield* session.append({ kind: "assistant", text: "", calls: [{ id: "same", name: "sample", input: {} }] })
  yield* session.append({ kind: "tool-result", id: "same", name: "sample", result: { kind: "success", value } })
  yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
})

const values = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap((message) =>
    message.role === "tool" ? message.content.flatMap((part) => part.type === "tool-result" ? [part.result] : []) : []
  )

test("the current model's input cap determines how many older tool results are pruned", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm } = yield* setup({ automatic: budget, toolResultPreviewBytes: 256 })
    yield* toolTurn(session, "A".repeat(4000))
    yield* toolTurn(session, "B".repeat(4000))
    yield* toolTurn(session, "latest")
    const main = yield* summaryModel("Done", (prompt) => {
      expect(values(prompt)).toEqual([expect.stringContaining("omitted"), expect.stringContaining("omitted"), "latest"])
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main), {
      models: [{ id: selection.model.id, maxInputTokens: 500 }]
    })
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Done")
    expect(JSON.stringify(yield* session.records)).not.toContain("omitted")
  })))
})

test("pruning survives a refresh and a later step but rollback invalidates the segment's previews", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm, events } = yield* setup({
      automatic: { contextWindow: 8000, outputReserve: 0, safetyMargin: 0 },
      intraTurn: true,
      toolResultPreviewBytes: 256
    })
    const old = "old".repeat(8500)
    yield* toolTurn(session, old)
    yield* toolTurn(session, "latest")
    const sent: Array<Array<unknown>> = []
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          sent.push(values(prompt))
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    yield* events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        const current = JSON.stringify(step.request)
        expect(JSON.stringify(yield* step.refreshRequest)).toBe(current)
        expect(step.sources?.resultSeqs?.size).toBe(2)
      })
    )
    const turnId = TurnId.make(randomUUID())
    yield* loop.runTurn({ ...selection, session, turnId, text: "X".repeat(5000) })
    const more = TurnId.make(randomUUID())
    yield* loop.runTurn({ ...selection, session, text: "More", turnId: more })
    expect(sent[0]).toEqual([expect.stringContaining("omitted"), "latest"])
    expect(sent[1]).toEqual(sent[0]!)
    expect(JSON.stringify(yield* session.records)).not.toContain("omitted")
    expect(JSON.stringify((yield* session.timeline!.snapshot).history)).toContain(old)
    yield* session.revertBefore(more)
    yield* session.revertBefore(turnId)
    yield* loop.runTurn({ ...selection, session, text: "Short" })
    expect(sent[2]).toEqual([old, "latest"])
  })))
})

test("provider overflow retries only the model with a smaller projection and fresh usage", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm, tools } = yield* setup({ automatic: budget, toolResultPreviewBytes: 256 })
    let executions = 0
    yield* tools.register({
      name: "sample",
      description: "Sample",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++executions === 1 ? "A".repeat(2000) : "B")
    })
    const prompts: Array<Prompt.Prompt> = []
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          prompts.push(prompt)
          if (prompts.length <= 2) return [{ type: "tool-call", name: "sample", id: "same", params: {} }]
          if (prompts.length === 3) {
            return yield* new AiError.AiError({
              module: "test",
              method: "generateText",
              reason: new AiError.InvalidRequestError({
                metadata: { test: { errorCode: "context_length_exceeded" } }
              })
            })
          }
          return [{ type: "text", text: "Done" }, {
            type: "finish",
            reason: "stop",
            usage: { inputTokens: { total: 123 }, outputTokens: {} }
          }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Run once" })).toBe("Done")
    expect(prompts).toHaveLength(4)
    expect(values(prompts[2]!)).toEqual(["A".repeat(2000), "B"])
    expect(values(prompts[3]!)).toEqual([expect.stringContaining("omitted"), "B"])
    expect(executions).toBe(2)
    const history = yield* session.history
    expect(history.filter((event) => event.kind === "user")).toHaveLength(1)
    const prefix = yield* requestPrefix({
      ...selection,
      prompt: prompts[3]!,
      tools: (yield* tools.snapshot).definitions
    })
    expect(history.at(-1)).toMatchObject({ usage: { ...prefix, inputTokens: { total: 123 } } })
  })))
})

test("summary sizing and refresh retain previews when pruning alone cannot reclaim enough space", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm } = yield* setup({
      automatic: { contextWindow: 6000, outputReserve: 0, safetyMargin: 0 },
      keepRecentTurns: 2,
      toolResultPreviewBytes: 256,
      summaryWindow: 12000
    })
    yield* addTurn(session, "A".repeat(12000))
    yield* toolTurn(session, "Z".repeat(25000))
    yield* toolTurn(session, "latest")
    let summaries = 0
    const summary = yield* summaryModel("Prior work", () => summaries++)
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          expect(JSON.stringify(prompt)).toContain("Prior work")
          expect(values(prompt)).toEqual([expect.stringContaining("omitted"), "latest"])
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Done")
    expect(summaries).toBe(1)
    expect(JSON.stringify(yield* session.contextHistory)).toContain("Z".repeat(25000))
  })))
})

test("cancelling a request after pruning leaves original records and the next turn usable", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm } = yield* setup({
      automatic: { contextWindow: 6000, outputReserve: 0, safetyMargin: 0 },
      toolResultPreviewBytes: 256
    })
    const old = "A".repeat(25000)
    yield* toolTurn(session, old)
    yield* toolTurn(session, "latest")
    const entered = yield* Deferred.make<void>()
    let requests = 0
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          expect(values(prompt)).toEqual([expect.stringContaining("omitted"), "latest"])
          if (++requests === 1) {
            yield* Deferred.succeed(entered, undefined)
            return yield* Effect.never
          }
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    const running = yield* loop.runTurn({ ...selection, session, text: "Cancel" }).pipe(Effect.forkChild)
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(running)
    expect(JSON.stringify(yield* session.history)).toContain(old)
    expect(JSON.stringify(yield* session.records)).not.toContain("omitted")
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Done")
    expect(requests).toBe(2)
  })))
})

test("if previews cannot fit the retained request, no model or tool runs", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm, events } = yield* setup({
      automatic: { contextWindow: 4000, outputReserve: 0, safetyMargin: 0 },
      keepRecentTurns: 2,
      toolResultPreviewBytes: 256
    })
    yield* toolTurn(session, "A".repeat(25000))
    yield* toolTurn(session, "B".repeat(25000))
    let requests = 0
    const main = yield* makeModel({
      generateText: () =>
        Effect.sync(() => {
          requests++
          return [{ type: "text", text: "unexpected" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    let projected: (() => string) | undefined
    yield* events.on(AgentEvents.PreStep, (step) =>
      Effect.sync(() => {
        projected = () => JSON.stringify(step.request.prompt)
      }), { prepend: true })
    expect(yield* Effect.flip(loop.runTurn({ ...selection, session, text: "Continue" }))).toMatchObject({
      reason: "context-overflow"
    })
    expect(projected?.()).toContain("omitted")
    expect(projected?.()).toContain("B".repeat(25000))
    expect(requests).toBe(0)
    expect(JSON.stringify(yield* session.history)).not.toContain("omitted")
  })))
})

test("a custom estimator that assigns no savings leaves the request and history unchanged", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm } = yield* setup({
      automatic: { contextWindow: 1000, outputReserve: 0, safetyMargin: 0 },
      toolResultPreviewBytes: 256,
      keepRecentTurns: 2,
      estimate: (text) => text.includes("sample") ? 950 : 100
    })
    const original = "old".repeat(1000)
    yield* toolTurn(session, original)
    yield* toolTurn(session, "latest")
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.sync(() => {
          expect(values(prompt)).toEqual([original, "latest"])
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "Continue" })).toBe("Done")
    expect(JSON.stringify(yield* session.history)).not.toContain("omitted")
  })))
})

test("intra-turn recovery retries only the model, pins inputs and feeds the next whole-turn summary once", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, llm, tools, compact } = yield* setup({
      automatic: budget,
      intraTurn: true,
      keepRecentTurns: 0,
      summaryWindow: 16000
    })
    const old = "first".repeat(200)
    let executions = 0
    yield* tools.register({
      name: "sample",
      description: "Sample",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++executions === 1 ? old : "latest")
    })
    const inputs: Array<string> = []
    const summary = yield* summaryModel("Saved progress", (prompt) => inputs.push(JSON.stringify(prompt)))
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    const prompts: Array<Prompt.Prompt> = []
    const main = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          prompts.push(prompt)
          if (prompts.length <= 2) return [{ type: "tool-call", name: "sample", id: "same", params: {} }]
          if (prompts.length === 3) {
            return yield* new AiError.AiError({
              module: "test",
              method: "generateText",
              reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
            })
          }
          return [{ type: "text", text: "Done" }]
        })
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    yield* session.enqueueContext({ source: "rule", text: "Pinned rule" })
    const steering = ["Follow-up"]
    expect(
      yield* loop.runTurn({
        ...selection,
        session,
        text: "Original goal",
        takeSteering: () => Effect.sync(() => steering.splice(0))
      })
    ).toBe("Done")
    expect(prompts).toHaveLength(4)
    expect(executions).toBe(2)
    expect(values(prompts[2]!)).toEqual([old, "latest"])
    expect(values(prompts[3]!)).toEqual(["latest"])
    const retry = JSON.stringify(prompts[3])
    for (const text of ["Original goal", "Follow-up", "Pinned rule", "<history-summary>"]) {
      expect(retry.split(text)).toHaveLength(2)
    }
    expect(inputs[0]).toContain(old)
    expect(inputs[0]).not.toContain("Pinned rule")
    const history = yield* session.history
    expect(JSON.stringify(history)).toContain(old)
    expect(yield* compact.compact(session, request, budget)).toMatchObject({
      kind: "committed",
      commit: { version: 1 }
    })
    expect(inputs).toHaveLength(2)
    expect(inputs[1]).toContain("Saved progress")
    expect(inputs[1]).toContain("latest")
    expect(inputs[1]).not.toContain(old)
    expect(yield* session.contextHistory).toHaveLength(1)
    expect(yield* session.history).toEqual(history)
  })))
})

for (const failure of ["cancel", "timeout", "stale", "empty", "oversize"] as const) {
  test(`intra-turn summary failure (${failure}) leaves the original steps intact`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, loop, tools, llm } = yield* setup({
        automatic: { contextWindow: 4000, outputReserve: 0, safetyMargin: 0 },
        intraTurn: true,
        timeoutMs: failure === "timeout" ? 100 : 5000
      })
      let executions = 0
      yield* tools.register({
        name: "sample",
        description: "Sample",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () => Effect.sync(() => String(++executions).repeat(8400))
      })
      let requests = 0
      const main = yield* makeModel({
        generateText: () =>
          Effect.sync(() => [{ type: "tool-call", name: "sample", id: String(++requests), params: {} }])
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
      const entered = yield* Deferred.make<void>()
      const summary = yield* makeModel({
        generateText: () =>
          Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            if (failure === "cancel" || failure === "timeout") return yield* Effect.never
            if (failure === "stale") {
              yield* session.append({ kind: "context", source: "test", text: "Late" }).pipe(Effect.orDie)
            }
            return [{
              type: "text",
              text: failure === "empty" ? "" : failure === "oversize" ? "大".repeat(280) : "Progress"
            }, {
              type: "finish",
              reason: "stop",
              usage: { inputTokens: {}, outputTokens: {} }
            }]
          })
      })
      yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
      const run = loop.runTurn({ ...selection, session, text: "Start", maxSteps: 4 })
      if (failure === "cancel") {
        const fiber = yield* run.pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        yield* Fiber.interrupt(fiber)
      } else {
        const error = yield* Effect.flip(run)
        expect(error).toMatchObject({ reason: "context-overflow" })
        if (failure === "empty") expect(error.message).toBe("Summary is empty")
        if (failure === "oversize") {
          expect(error.message).toBe("Summary estimate 210 exceeds the target of 200 tokens")
        }
      }
      expect(yield* Deferred.isDone(entered)).toBe(true)
      expect(requests).toBe(2)
      expect(executions).toBe(2)
      expect((yield* session.records).some((record) => record.type === "plugin:etsc/context-compaction")).toBe(false)
      expect(yield* session.contextHistory).toEqual(yield* session.history)
    })))
  })
}

for (const version of [1, 2] as const) {
  test(`automatic compaction chooses v${version} while protecting the recent turn and newest group`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, loop, llm, tools } = yield* setup({
        automatic: { contextWindow: 5000, outputReserve: 0, safetyMargin: 0 },
        intraTurn: true,
        summaryWindow: 16000
      })
      yield* addTurn(session, "old".repeat(version === 1 ? 1700 : 500))
      yield* addTurn(session, "Keep this turn")
      let executions = 0
      const first = "A".repeat(version === 1 ? 4500 : 12600)
      yield* tools.register({
        name: "sample",
        description: "Sample",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
        run: () => Effect.sync(() => ++executions === 1 ? first : "B".repeat(4650))
      })
      const inputs: Array<string> = []
      const summary = yield* summaryModel("Earlier", (prompt) => inputs.push(JSON.stringify(prompt)))
      yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
      const prompts: Array<Prompt.Prompt> = []
      const main = yield* makeModel({
        generateText: ({ prompt }) =>
          Effect.sync(() => {
            prompts.push(prompt)
            return prompts.length <= 2
              ? [{ type: "tool-call", name: "sample", id: String(prompts.length), params: {} }]
              : [{ type: "text", text: "Done" }]
          })
      })
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
      expect(yield* loop.runTurn({ ...selection, session, text: "Task" })).toBe("Done")
      expect(inputs).toHaveLength(1)
      expect(inputs[0]).toContain("old".repeat(110))
      expect(inputs[0]).not.toContain("Keep this turn")
      expect(inputs[0]!.includes(first)).toBe(version === 2)
      expect(JSON.stringify(prompts[2])).toContain("Keep this turn")
      expect(values(prompts[2]!)).toEqual(version === 1 ? [first, "B".repeat(4650)] : ["B".repeat(4650)])
      const entries = (yield* session.records).filter((record) => record.type === "plugin:etsc/context-compaction")
      expect(entries.map((record) => record.data)).toMatchObject([{ version }])
    })))
  })
}

for (const unit of ["bytes", "tokens"] as const) {
  test(`the summary prompt and validation share the ${unit} limit independently of reported output tokens`, async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, compact, llm } = yield* setup({
        ...(unit === "bytes" ? byteMeter : {}),
        keepRecentTurns: 0
      })
      yield* addTurn(session, "构建日志".repeat(100))
      const before = yield* session.records
      const exact = unit === "bytes" ? "界".repeat(65) + "🌱a" : "界".repeat(264) + "🌱🌱"
      let response = exact + "b"
      const model = yield* makeModel({
        generateText: ({ prompt }) =>
          Effect.gen(function*() {
            expect(yield* SummaryBudget).toEqual({ unit, limit: 200, stage: "direct" })
            expect(JSON.stringify(prompt)).toContain(unit === "bytes" ? "200 UTF-8 bytes" : "200 tokens")
            return [{ type: "text", text: response }, {
              type: "finish",
              reason: "stop",
              usage: { inputTokens: {}, outputTokens: { total: 17 } }
            }]
          })
      })
      yield* llm.registerProvider(summaryId, () => Effect.succeed(model))
      expect((yield* Effect.flip(compact.compact(session, request, budget))).message).toContain("201 exceeds")
      expect(yield* session.records).toEqual(before)
      response = exact
      expect(yield* compact.compact(session, request, budget)).toMatchObject({
        kind: "committed",
        commit: { summary: exact }
      })
      expect(yield* SummaryBudget).toBeUndefined()
    })))
  })
}

test("a failed mixed-language chunk or merge publishes nothing and the same history can be retried", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, compact, llm, loop } = yield* setup({
      keepRecentTurns: 0,
      summaryWindow: 32768,
      summaryOutputReserve: 1024,
      ...byteMeter,
      maxSummaryTokens: 1024
    })
    yield* addTurn(session, "日志 build-0.log 🌱 ".repeat(950))
    const before = yield* session.records
    const attempts: Array<SummaryBudget> = []
    let fault: "chunk" | "merge" | "length" | "none" = "chunk"
    const summary = yield* makeModel({
      generateText: ({ prompt }) =>
        Effect.gen(function*() {
          const current = yield* SummaryBudget
          if (!current) return yield* Effect.die("Missing summary budget")
          attempts.push(current)
          expect(current.unit).toBe("bytes")
          expect(JSON.stringify(prompt)).toContain(`${current.limit} UTF-8 bytes`)
          expect(JSON.stringify(prompt)).not.toMatch(/\\u[dD][89a-fA-F][a-fA-F0-9]{2}/)
          const oversized = current.stage === fault && attempts.length > 1
          const text = oversized ? "中".repeat(342) : current.stage === "merge" ? "已修复 JOB-1234" : "工单 JOB-1234"
          return [{ type: "text", text }, {
            type: "finish",
            reason: fault === "length" && current.stage === "merge" ? "length" : "stop",
            usage: { inputTokens: { total: 9962 }, outputTokens: { total: 371 } }
          }]
        })
    })
    yield* llm.registerProvider(summaryId, () => Effect.succeed(summary))
    for (const failure of ["chunk", "merge", "length"] as const) {
      fault = failure
      attempts.length = 0
      const error = yield* Effect.flip(compact.compact(session, request, budget))
      expect(error.message).toBe(
        failure === "length"
          ? "Summary stopped with reason: length"
          : "Summary estimate 1026 exceeds the target of 1024 UTF-8 bytes"
      )
      expect(attempts.map((item) => item.stage)).toEqual(
        failure === "chunk" ? ["chunk", "chunk"] : ["chunk", "chunk", "merge"]
      )
      expect(yield* session.records).toEqual(before)
      expect(yield* session.contextHistory).toEqual(yield* session.history)
    }
    fault = "none"
    expect(yield* compact.compact(session, request, budget)).toMatchObject({
      kind: "committed",
      commit: { summary: "已修复 JOB-1234" }
    })
    expect(yield* session.records).toHaveLength(before.length + 1)
    const main = yield* summaryModel("Done", (prompt) => {
      expect(JSON.stringify(prompt)).toContain("已修复 JOB-1234")
      expect(JSON.stringify(prompt)).not.toContain("日志 build-0.log")
    })
    yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(main))
    expect(yield* loop.runTurn({ ...selection, session, text: "继续" })).toBe("Done")
  })))
})

test("the default meter admits exactly the input capacity and rejects a single extra UTF-8 byte", async () => {
  for (const extra of ["", "x"]) {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { session, llm, loop } = yield* setup({ automatic: { contextWindow: 1000, outputReserve: 50 } })
      let calls = 0
      const model = yield* summaryModel("Accepted", () => calls++)
      yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
      // 50 reserved output + 50 safety margin leave 900 tokens, or 3,600 projected bytes.
      const text = "界".repeat(1197) + "ab" + extra
      const run = loop.runTurn({ ...selection, session, text })
      if (extra) {
        expect(yield* Effect.flip(run)).toMatchObject({ reason: "context-overflow" })
        expect(calls).toBe(0)
      } else {
        expect(yield* run).toBe("Accepted")
        expect(calls).toBe(1)
      }
    })))
  }
})
