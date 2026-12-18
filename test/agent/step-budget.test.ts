import {
  AgentEvents,
  AgentLoop,
  ContextBudgets,
  ContextMessages,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  SessionManager
} from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import { modelStream } from "./model-stream.ts"

const model = Model.make({ providerId: "test", id: "chat" })
const settings = (contextWindow: number): ContextBudgets.BudgetSettings => ({
  budget: { contextWindow, outputReserve: 100, safetyMargin: 0 },
  unit: "tokens",
  estimateText: (text) => Effect.succeed(text.length)
})
const setup = Effect.fnUntraced(function*() {
  const { registry, events } = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), runtime()))
  const sessions = yield* registry.get(SessionManager)
  return {
    events,
    session: yield* sessions.create,
    sessions,
    llm: yield* registry.get(Llm),
    loop: yield* registry.get(AgentLoop),
    contexts: yield* registry.get(ContextMessages)
  }
})

const reply = () =>
  LanguageModel.make({
    generateText: () => Effect.die("Expected streaming"),
    streamText: () => modelStream(Effect.succeed([{ type: "text-delta", id: "answer", delta: "Done" }]))
  })

test("a step resolves its budget before preparing context and reuses it through refresh and retry", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, loop, session, contexts, events } = yield* setup()
    let window = 4000
    let resolutions = 0
    let attempts = 0
    const prepared: Array<ContextBudgets.PrepareBudget | undefined> = []
    const steps: Array<ContextBudgets.StepBudget | undefined> = []
    yield* ContextBudgets.register(llm, () =>
      Effect.sync(() => {
        resolutions++
        return settings(window)
      }))
    yield* contexts.register({
      name: "budget-test",
      order: 0,
      prepare: ({ budget }) =>
        Effect.sync(() => {
          prepared.push(budget)
          return new Map([["capacity", String(budget?.capacity.available)]])
        })
    })
    const provider = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: () =>
        modelStream(Effect.gen(function*() {
          if (++attempts === 1) {
            return yield* new AiError.AiError({
              module: "test",
              method: "streamText",
              reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
            })
          }
          return [{ type: "text-delta", id: "answer", delta: "Done" }]
        }))
    })
    yield* llm.registerProvider(model.providerId, () => Effect.succeed(provider), {
      models: [{ id: model.id, contextWindow: 8000 }]
    })
    yield* events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        steps.push(step.budget)
        expect(prepared.at(-1)).toBe(step.budget?.view)
        expect(step.request.expectedCatalog).toBe(step.budget?.catalog)
        if (steps.length === 1) {
          window = 1000
          yield* step.refreshRequest
          expect(prepared.at(-1)).toBe(step.budget?.view)
        }
      })
    )
    yield* events.on(
      AgentEvents.RequestError,
      Effect.fnUntraced(function*({ step, error }) {
        expect(error.reason).toBe("context-overflow")
        expect(step.budget).toBe(steps[0])
        yield* step.refreshRequest
        expect(prepared.at(-1)).toBe(steps[0]?.view)
        return "retry"
      })
    )
    yield* events.on(
      AgentEvents.FinishStep,
      ({ step }) => Effect.succeed(step === 1 ? { action: "continue" } : undefined)
    )

    expect(yield* loop.runTurn({ session, model, text: "Continue" })).toBe("Done")
    expect(resolutions).toBe(2)
    expect(attempts).toBe(3)
    expect(prepared.map((budget) => budget?.capacity.available)).toEqual([3900, 3900, 3900, 900])
    expect(prepared[0]).toBe(prepared[2])
    expect(steps[0]).not.toBe(steps[1])
    expect((yield* session.history).filter((event) => event.kind === "context")).toHaveLength(2)
  }))))

test("budget policies are scoped to Llm instances, can select by session, and reject duplicates", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const first = yield* setup()
    const second = yield* setup()
    const one = { session: first.session, model }
    const two = { session: second.session, model }
    expect(yield* ContextBudgets.resolveStep(first.llm, one)).toBeUndefined()
    yield* first.llm.registerProvider(model.providerId, reply)
    yield* second.llm.registerProvider(model.providerId, reply)
    const another = yield* first.sessions.create
    yield* Effect.scoped(Effect.gen(function*() {
      yield* ContextBudgets.register(
        first.llm,
        ({ session }) => Effect.succeed(session === first.session ? settings(4096) : undefined)
      )
      expect(yield* ContextBudgets.resolveStep(second.llm, two)).toBeUndefined()
      expect(yield* ContextBudgets.resolveStep(first.llm, { session: another, model })).toBeUndefined()
      yield* ContextBudgets.register(second.llm, () => Effect.succeed({ ...settings(1024), unit: "bytes" }))
      const duplicate = yield* Effect.flip(ContextBudgets.register(first.llm, () => Effect.succeed(settings(512))))
      expect(duplicate).toMatchObject({
        _tag: "SessionError",
        message: "A context budget policy is already registered"
      })
      expect((yield* ContextBudgets.resolveStep(first.llm, one))?.view.capacity.available).toBe(3996)
      expect((yield* ContextBudgets.resolveStep(second.llm, two))?.view.capacity).toMatchObject({
        unit: "bytes",
        available: 924
      })
    }))
    expect(yield* ContextBudgets.resolveStep(first.llm, one)).toBeUndefined()
    expect(yield* ContextBudgets.resolveStep(second.llm, two)).toBeUndefined()
    yield* ContextBudgets.register(first.llm, () => Effect.succeed(settings(2048)))
    expect((yield* ContextBudgets.resolveStep(first.llm, one))?.view.capacity.available).toBe(1948)
  }))))

test("invalid capacity and excessive output reserves fail before preparing or committing context", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, loop, contexts, session } = yield* setup()
    let window = 4096
    yield* ContextBudgets.register(llm, () => Effect.succeed(settings(window)))
    yield* llm.registerProvider(model.providerId, () => Effect.die("Unexpected provider call"))
    yield* contexts.register({
      name: "unexpected",
      order: 0,
      prepare: () => Effect.die("Unexpected context preparation")
    })
    expect(yield* Effect.flip(loop.runTurn({ session, model, text: "Hello", maxOutputTokens: 101 })))
      .toMatchObject({
        _tag: "SessionError",
        message: "maxOutputTokens 101 exceeds the output reserve of 100 for test/chat"
      })
    window = 100
    expect(yield* Effect.flip(loop.runTurn({ session, model, text: "Again" })))
      .toMatchObject({ _tag: "SessionError", message: "No input budget remains" })
    window = Infinity
    expect(yield* Effect.flip(loop.runTurn({ session, model, text: "Again" })))
      .toMatchObject({ _tag: "SessionError", message: "Invalid request budget" })
    expect((yield* session.history).filter((event) => event.kind === "context")).toEqual([])
  }))))

test("a budgeted step cannot dispatch to a provider replaced during context preparation", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { llm, loop, contexts, session } = yield* setup()
    const owner = yield* Effect.scope
    const original = yield* Scope.fork(owner)
    yield* llm.registerProvider(model.providerId, () => Effect.die("Unexpected original provider call"), {
      models: [{ id: model.id, contextWindow: 4096 }]
    }).pipe(Scope.provide(original))
    yield* ContextBudgets.register(llm, () => Effect.succeed(settings(8192)))
    const capacities: Array<number | undefined> = []
    let replaced = false
    yield* contexts.register({
      name: "replace-provider",
      order: 0,
      prepare: Effect.fnUntraced(function*({ budget }) {
        capacities.push(budget?.capacity.available)
        if (!replaced) {
          replaced = true
          yield* Scope.close(original, Exit.void)
          yield* llm.registerProvider(model.providerId, reply, {
            models: [{ id: model.id, contextWindow: 2048 }]
          }).pipe(Scope.provide(owner), Effect.orDie)
        }
        return new Map()
      })
    })
    expect(yield* Effect.flip(loop.runTurn({ session, model, text: "Hello" })))
      .toMatchObject({ _tag: "LlmError", message: "Provider registration changed: test" })
    expect(yield* loop.runTurn({ session, model, text: "Again" })).toBe("Done")
    expect(capacities).toEqual([3996, 1948])
  }))))
