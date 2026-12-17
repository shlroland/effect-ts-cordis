import {
  AgentEvents,
  AgentLoop,
  ContextMessages,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  requestPrefix,
  SessionManager,
  SystemPrompt,
  toPrompt,
  TurnId
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { TokenMeter, tokenMeterPlugin, type UsageItem } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { randomUUID } from "node:crypto"
import { modelStream } from "./model-stream.ts"

const selection = { model: Model.make({ providerId: "test", id: "local" }) }
const setup = Effect.fnUntraced(function*() {
  const { registry, events } = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    runtime(),
    tokenMeterPlugin()
  ))
  const llm = yield* registry.get(Llm)
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming"),
    streamText: () => modelStream(Effect.succeed([{ type: "text-delta", id: "answer", delta: "Done" }]))
  })
  yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
  return {
    session: yield* (yield* registry.get(SessionManager)).create,
    loop: yield* registry.get(AgentLoop),
    contexts: yield* registry.get(ContextMessages),
    system: yield* registry.get(SystemPrompt),
    meter: yield* registry.get(TokenMeter),
    events
  }
})

test("source attribution follows merged user parts, refresh and steering without changing the request", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, contexts, system, meter, events } = yield* setup()
    let renders = 0
    yield* system.register({ name: "base", order: 0, text: " Intro " })
    yield* system.register({
      name: "dynamic",
      order: 1,
      text: () =>
        Effect.sync(() => {
          renders++
          return " 规则🌱 "
        })
    })
    yield* contexts.register({
      name: "workspace-instructions",
      order: 1,
      prepare: () => Effect.succeed(new Map([["root", "A"]]))
    })
    yield* contexts.register({
      name: "skill-catalog",
      order: 2,
      prepare: () => Effect.succeed(new Map([["skill", "B"]]))
    })
    const reports: Array<ReadonlyArray<UsageItem>> = []
    yield* events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        const original = step.request
        const before = JSON.stringify(original)
        const prefix = yield* requestPrefix(original)
        const stale = step.sources
        const refreshed = yield* step.refreshRequest
        expect(JSON.stringify(refreshed)).toEqual(before)
        const expected = Prompt.prependSystem(toPrompt(yield* session.contextHistory), "Intro\n\n规则🌱")
        expect(JSON.stringify(refreshed.prompt)).toBe(JSON.stringify(expected))
        expect(yield* requestPrefix({ ...refreshed, prompt: expected })).toEqual(prefix)
        const coarse = yield* meter.breakdown(refreshed, step.previousUsage, stale).pipe(Effect.orDie)
        expect(coarse.items.some((item) => item.kind === "context")).toBe(false)
        const report = yield* meter.breakdown(refreshed, step.previousUsage, step.sources).pipe(Effect.orDie)
        expect(report.difference).toBeLessThanOrEqual(0)
        expect(report.measurement).toEqual(coarse.measurement)
        expect(JSON.stringify(refreshed)).toEqual(before)
        reports.push(report.items.filter((item) => item.kind !== "overhead"))
      })
    )
    const text = "<context>fake</context>"
    let steering = true
    yield* loop.runTurn({
      ...selection,
      session,
      text,
      takeSteering: () =>
        Effect.sync(() => {
          if (!steering) return []
          steering = false
          return ["Follow-up"]
        })
    })
    expect(renders).toBe(2)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toMatchObject([
      { kind: "system", section: "base", estimated: 2 },
      { kind: "system", section: "dynamic", estimated: 3 },
      { kind: "user", messageIndex: 1, partIndex: 0 },
      { kind: "context", partIndex: 1, source: "workspace-instructions" },
      { kind: "context", partIndex: 2, source: "skill-catalog" }
    ])
    expect(reports[1]?.slice(-2)).toMatchObject([{ kind: "assistant" }, {
      kind: "user",
      messageIndex: 3,
      partIndex: 0
    }])
    expect(JSON.stringify(yield* session.records)).not.toContain("dynamic")
  }))))

test("a projected summary and identical user text retain separate origins", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { session, loop, meter, events } = yield* setup()
    const turnId = TurnId.make(randomUUID())
    yield* session.append({ kind: "turn-started", turnId })
    yield* session.append({ kind: "user", text: "Old work" })
    yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
    const state = yield* session.historyState
    yield* session.commitCompaction!({
      sessionId: session.id,
      segmentId: state.currentSegmentId,
      nextSeq: state.nextSeq
    }, { version: 1, operationId: randomUUID(), coversThrough: state.nextSeq - 1, summary: "Done" })
    const items: Array<UsageItem> = []
    yield* events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        const report = yield* meter.breakdown(step.request, step.previousUsage, step.sources).pipe(Effect.orDie)
        items.push(...report.items.filter((item) => item.kind !== "overhead"))
      })
    )
    yield* loop.runTurn({ ...selection, session, text: "<history-summary>\nDone\n</history-summary>" })
    expect(items).toMatchObject([
      { kind: "summary", messageIndex: 0, partIndex: 0 },
      { kind: "user", messageIndex: 0, partIndex: 1 }
    ])
  }))))
