import {
  AgentEvents,
  AgentLoop,
  Agents,
  compactionRecord,
  type ContextBudgets,
  type ContextMessage,
  ContextMessages,
  Llm,
  type LlmRequest,
  Model,
  plugin as runtime,
  renderContextText,
  type Session,
  SessionManager,
  ToolError,
  Tools
} from "@etsc/agent-runtime"
import { type CompactionOptions, contextCompactionWithMeter } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { TokenMeter, type TokenMeterOptions, tokenMeterPlugin } from "@etsc/token-meter"
import { Skills, skillsPlugin, workspacePlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, Exit, FileSystem, type Path, Scope, Stream } from "effect"
import { AiError, LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"
import { generatedSkills, writeCatalogSkill } from "../../examples/long-task/SkillCatalog.ts"
import { modelStream } from "../agent/model-stream.ts"

const model = (id: string) => Model.make({ providerId: "chat", id })
const budget = { contextWindow: 16000, outputReserve: 1000, safetyMargin: 0 }
const catalog = (session: Session) =>
  session.contextHistory.pipe(
    Effect.map((history) =>
      history.filter((event): event is ContextMessage => event.kind === "context" && event.source === "skill-catalog")
    )
  )
const names = (messages: ReadonlyArray<ContextMessage>) =>
  messages.flatMap(({ text }) =>
    Array.from(text.matchAll(/Available skill: \{"name":"([^"]+)"/g), (match) => match[1]!)
  )
const cost = Effect.fnUntraced(function*(messages: ReadonlyArray<ContextMessage>, view: ContextBudgets.PrepareBudget) {
  let total = 0
  for (const [i, message] of messages.entries()) {
    total += yield* view.estimateText((i === 0 ? "" : "\n") + renderContextText(message.text))
  }
  return total
})

const fixture = Effect.fnUntraced(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const cwd = join(root, "project")
  yield* fs.makeDirectory(cwd)
  const write = (name: string, description = "Review source and test results.", fields = "") =>
    writeCatalogSkill(cwd, name, description, fields)
  const populate = Effect.forEach(generatedSkills, ({ name, description }) => write(name, description))
  const open = Effect.fnUntraced(
    function*(meterOptions: TokenMeterOptions = {}, options: Partial<CompactionOptions> = {}) {
      const app = yield* App.launch(Plugin.mergeAll(
        jsonlSessionPersistencePlugin({ root: join(root, "sessions") }),
        runtime(),
        workspacePlugin({ cwd, root: cwd }),
        skillsPlugin({ dynamicCatalogBudget: true }),
        contextCompactionWithMeter({
          provider: "chat",
          model: "summary",
          summaryWindow: 32768,
          summaryOutputReserve: 1024,
          keepRecentTurns: 0,
          automatic: budget,
          ...options
        }).pipe(Plugin.provide(tokenMeterPlugin(meterOptions)))
      ))
      const llm = yield* app.registry.get(Llm)
      const loop = yield* app.registry.get(AgentLoop)
      const sessions = yield* app.registry.get(SessionManager)
      const contexts = yield* app.registry.get(ContextMessages)
      const tools = yield* app.registry.get(Tools)
      const meter = yield* app.registry.get(TokenMeter)
      const prepared: Array<ContextBudgets.PrepareBudget | undefined> = []
      const requests: Array<
        {
          model: Model.Ref
          view: ContextBudgets.PrepareBudget
          prompt: Prompt.Prompt
          tools: NonNullable<LlmRequest["tools"]>
        }
      > = []
      yield* contexts.register({
        name: "observe-budget",
        order: 0,
        prepare: ({ budget }) =>
          Effect.sync(() => {
            prepared.push(budget)
            return new Map()
          })
      })
      yield* app.events.on(
        AgentEvents.PreStep,
        Effect.fnUntraced(function*(step) {
          const view = step.budget!.view
          expect(prepared.at(-1)).toBe(view)
          expect(step.request.expectedCatalog).toBe(step.budget!.catalog)
          expect(view.capacity.unit).toBe(meter.unit)
          expect(yield* view.estimateText("核对🚀")).toBe(yield* meter.estimate("核对🚀"))
          expect((yield* meter.measure(step.request)).total).toBeLessThanOrEqual(view.capacity.available)
          requests.push({
            model: step.request.model,
            view,
            prompt: Prompt.make(step.request.prompt),
            tools: step.request.tools ?? []
          })
        }, Effect.orDie)
      )
      return { app, llm, loop, sessions, contexts, tools, meter, requests }
    }
  )
  return { fs, cwd, write, populate, open }
})

const reply = (prompts: Array<Prompt.Prompt>, output = "Done") =>
  LanguageModel.make({
    generateText: () => Effect.die("Unexpected summary request"),
    streamText: ({ prompt }) =>
      modelStream(Effect.sync(() => {
        prompts.push(prompt)
        return [{ type: "text-delta", id: "answer", delta: output }]
      }))
  })

const run = (
  effect: Effect.Effect<unknown, unknown, Scope.Scope | FileSystem.FileSystem | Path.Path>
) => Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(layer)))

test("dynamic catalog allowance follows a model switch in one session and stays independent between agents", () =>
  run(Effect.gen(function*() {
    const { write, open } = yield* fixture()
    for (const name of ["alpha", "beta", "later"]) yield* write(name)
    const { app, llm, loop, sessions, tools, requests } = yield* open()
    let showLater = false
    yield* tools.registerPolicy({
      visible: (_, name) => name !== "later" || showLater,
      authorize: () => Effect.void
    })
    const prompts: Array<Prompt.Prompt> = []
    yield* llm.registerProvider(model("large").providerId, () => reply(prompts), {
      models: [{ id: model("large").id, contextWindow: 12000 }, { id: model("small").id, maxInputTokens: 1200 }]
    })
    const session = yield* sessions.create
    const turn = (id: string) => loop.runTurn({ session, model: model(id), text: "Review" })
    yield* turn("large")
    const initial = yield* catalog(session)
    expect(names(initial)).toEqual(["alpha", "beta"])
    expect(yield* cost(initial, requests[0]!.view)).toBeGreaterThan(24)
    showLater = true
    yield* turn("small")
    expect(yield* catalog(session)).toEqual(initial)
    yield* turn("large")
    const updated = yield* catalog(session)
    expect(names(updated)).toEqual(["alpha", "beta", "later"])
    expect(updated.slice(0, 1)).toEqual([...initial])
    expect(yield* cost(updated, requests[2]!.view)).toBeLessThanOrEqual(220)
    yield* turn("large")
    expect(yield* catalog(session)).toEqual(updated)
    expect(prompts[2]!.content).toEqual(prompts[3]!.content.slice(0, prompts[2]!.content.length))

    const agents = yield* app.registry.get(Agents)
    const small = yield* agents.create({ model: model("small") })
    const large = yield* agents.create({ model: model("large") })
    yield* small.send("Review")
    yield* large.send("Review")
    const smallCatalog = yield* catalog(small.session)
    expect(names(smallCatalog).length).toBeGreaterThan(0)
    expect(names(smallCatalog).length).toBeLessThan(3)
    expect(yield* cost(smallCatalog, requests[4]!.view)).toBeLessThanOrEqual(24)
    expect(names(yield* catalog(large.session))).toEqual(["alpha", "beta", "later"])
    expect(requests.map(({ view }) => view.capacity.available)).toEqual([11000, 1200, 11000, 11000, 1200, 11000])
    expect(prompts).toEqual(requests.map(({ prompt }) => prompt))
    expect((yield* session.records).filter(({ type }) => type === compactionRecord)).toHaveLength(0)
  })))

for (const unit of ["tokens", "bytes"] as const) {
  test(`host ${unit} capacity and model metadata are resolved before catalog preparation`, () =>
    run(Effect.gen(function*() {
      const { write, open } = yield* fixture()
      for (const name of ["alpha", "beta", "gamma"]) yield* write(name, "核对中文和 TypeScript 代码。".repeat(12))
      const { llm, loop, sessions, requests } = yield* open(
        unit === "bytes" ? { unit, estimate: (text) => Buffer.byteLength(text) } : {},
        { automatic: { contextWindow: 8000, outputReserve: 1000, safetyMargin: 500 } }
      )
      const prompts: Array<Prompt.Prompt> = []
      yield* llm.registerProvider(model("undeclared").providerId, () => reply(prompts), {
        models: [{ id: model("limited").id, contextWindow: 5000, maxInputTokens: 2000 }],
        supportsMaxOutputTokens: true
      })
      for (const [id, available] of [["undeclared", 6500], ["limited", unit === "bytes" ? 6500 : 2000]] as const) {
        const session = yield* sessions.create
        yield* loop.runTurn({ session, model: model(id), text: "Review", maxOutputTokens: 1000 })
        const view = requests.at(-1)!.view
        expect(view.capacity.available).toBe(available)
        const messages = yield* catalog(session)
        expect(names(messages).length).toBeGreaterThan(0)
        expect(yield* cost(messages, view)).toBeLessThanOrEqual(Math.floor(available / 50))
        if (unit === "tokens") {
          const invalid = yield* sessions.create
          expect(
            (yield* Effect.flip(
              loop.runTurn({ session: invalid, model: model(id), text: "Review", maxOutputTokens: 1001 })
            )).message
          )
            .toContain("exceeds the output reserve")
          expect(yield* catalog(invalid)).toEqual([])
        }
      }
      expect(prompts).toEqual(requests.map(({ prompt }) => prompt))
    })))
}

test("a provider rebind during preparation rejects dispatch and the following step resolves its new catalog", () =>
  run(Effect.gen(function*() {
    const { write, open } = yield* fixture()
    yield* write("alpha")
    yield* write("beta")
    const { llm, loop, sessions, contexts, requests } = yield* open()
    const scope = yield* Effect.scope
    const previous = yield* Scope.fork(scope)
    const prompts: Array<Prompt.Prompt> = []
    yield* llm.registerProvider(model("chat").providerId, () => Effect.die("Stale provider dispatched"), {
      models: [{ id: model("chat").id, contextWindow: 10000 }]
    }).pipe(Scope.provide(previous))
    let rebound = false
    yield* contexts.register({
      name: "rebind",
      order: 10,
      prepare: Effect.fnUntraced(function*() {
        if (!rebound) {
          rebound = true
          yield* Scope.close(previous, Exit.void)
          yield* llm.registerProvider(model("chat").providerId, () => reply(prompts), {
            models: [{ id: model("chat").id, maxInputTokens: 1000 }]
          }).pipe(Scope.provide(scope), Effect.orDie)
        }
        return new Map()
      })
    })
    const session = yield* sessions.create
    expect((yield* Effect.flip(loop.runTurn({ session, model: model("chat"), text: "Review" }))).message).toContain(
      "Provider registration changed"
    )
    expect(prompts).toEqual([])
    yield* loop.runTurn({ session, model: model("chat"), text: "Continue" })
    expect(requests.map(({ view }) => view.capacity.available)).toEqual([1000])
    expect(prompts).toHaveLength(1)
  })))

test("a byte-budgeted step preserves provider Usage without mixing its token total into byte estimates", () =>
  run(Effect.gen(function*() {
    const { write, open } = yield* fixture()
    yield* write("alpha")
    const { app, llm, loop, sessions, meter, requests } = yield* open(
      { unit: "bytes", estimate: (text) => Buffer.byteLength(text) },
      { automatic: { contextWindow: 8000, outputReserve: 1000, safetyMargin: 500 } }
    )
    const provider = yield* LanguageModel.make({
      generateText: () => Effect.die("Unexpected summary"),
      streamText: () =>
        Stream.make(
          { type: "text-delta", id: "answer", delta: "Done" },
          { type: "finish", reason: "stop", usage: { inputTokens: { total: 12000 }, outputTokens: {} } }
        )
    })
    yield* llm.registerProvider(model("chat").providerId, () => Effect.succeed(provider))
    const session = yield* sessions.create
    let checked = false
    yield* app.events.on(
      AgentEvents.PreStep,
      Effect.fnUntraced(function*(step) {
        if (!step.previousUsage) return
        checked = true
        expect(step.previousUsage.usage.inputTokens.total).toBe(12000)
        expect(yield* meter.measure(step.request, step.previousUsage)).toEqual(yield* meter.measure(step.request))
      }, Effect.orDie)
    )
    for (const text of ["Review", "Continue"]) {
      expect(yield* loop.runTurn({ session, model: model("chat"), text })).toBe("Done")
    }
    expect(checked).toBe(true)
    expect(requests).toHaveLength(2)
    expect(yield* catalog(session)).toHaveLength(1)
    expect((yield* session.records).filter(({ type }) => type === compactionRecord)).toHaveLength(0)
  })))

test(
  "a large discovered catalog survives JSONL replay, real tool calls, deletion and permission changes",
  () =>
    run(Effect.gen(function*() {
      const { fs, cwd, write, populate, open } = yield* fixture()
      yield* populate
      const omitted = generatedSkills.at(-1)!.name
      const first = yield* Effect.scoped(Effect.gen(function*() {
        const { app, llm, loop, sessions, requests } = yield* open()
        expect((yield* app.registry.get(Skills)).catalog).toHaveLength(240)
        const prompts: Array<Prompt.Prompt> = []
        const provider = yield* LanguageModel.make({
          generateText: () => Effect.die("Unexpected summary"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              prompts.push(prompt)
              if (prompts.length === 2) {
                return [{ type: "tool-call", name: "skill", id: "omitted", params: { name: omitted } }]
              }
              return [{ type: "text-delta", id: "answer", delta: "Done" }]
            }))
        })
        yield* llm.registerProvider(model("medium").providerId, () => Effect.succeed(provider), {
          models: [{ id: model("medium").id, maxInputTokens: 5000 }]
        })
        const session = yield* sessions.create
        const turn = (text: string) => loop.runTurn({ session, model: model("medium"), text })
        yield* turn("Review")
        const initial = yield* catalog(session)
        const displayed = names(initial)
        expect(displayed.length).toBeGreaterThan(3)
        expect(displayed.length).toBeLessThan(240)
        expect(displayed).not.toContain(omitted)
        const spent = yield* cost(initial, requests[0]!.view)
        expect(spent).toBeGreaterThan(40)
        expect(spent).toBeLessThanOrEqual(100)
        yield* turn("Use omitted skill")
        expect(JSON.stringify(prompts[2])).toContain(`Body ${omitted}`)
        expect((yield* session.history).filter((event) => event.kind === "tool-result")).toMatchObject([
          { name: "skill", result: { kind: "success", value: { name: omitted, content: `Body ${omitted}` } } }
        ])
        yield* turn(`/skill:${omitted}`)
        expect(JSON.stringify(prompts[3])).toContain(`Body ${omitted}`)
        expect(yield* catalog(session)).toEqual(initial)
        expect(prompts).toEqual(requests.map(({ prompt }) => prompt))
        for (let i = 1; i < prompts.length; i++) {
          expect(prompts[i - 1]!.content).toEqual(prompts[i]!.content.slice(0, prompts[i - 1]!.content.length))
        }
        return { id: session.id, initial, displayed, spent, prompt: prompts.at(-1)! }
      }))
      const [deleted, disabled, denied] = first.displayed as [string, string, string, ...Array<string>]
      yield* fs.remove(join(cwd, ".agents", "skills", deleted), { recursive: true })
      yield* write(
        disabled,
        generatedSkills.find(({ name }) => name === disabled)!.description,
        "metadata:\n  opencode/autoinvoke: false\n"
      )
      yield* write("aaa-new")
      const { app, llm, loop, sessions, tools, requests } = yield* open()
      expect((yield* app.registry.get(Skills)).catalog).toHaveLength(240)
      yield* tools.registerPolicy({
        visible: (_, name) => name !== denied,
        authorize: ({ targets }) =>
          targets.some(({ resource }) => resource === denied)
            ? Effect.fail(new ToolError({ message: "Denied skill" }))
            : Effect.void
      })
      const prompts: Array<Prompt.Prompt> = []
      yield* llm.registerProvider(model("small").providerId, () => reply(prompts), {
        models: [{ id: model("small").id, maxInputTokens: 2000 }]
      })
      const session = yield* sessions.resume(first.id)
      expect(yield* catalog(session)).toEqual(first.initial)
      const turn = (text: string) => loop.runTurn({ session, model: model("small"), text })
      yield* turn("Continue")
      const updated = yield* catalog(session)
      expect(updated).toHaveLength(2)
      expect(updated[0]).toEqual(first.initial[0])
      expect(updated[1]!.text).toBe(
        [deleted, disabled, denied].map((name) => `Skill "${name}" is no longer listed. Disregard its earlier summary.`)
          .join("\n\n")
      )
      expect(names(updated)).toEqual(first.displayed)
      expect(yield* cost(updated, requests[0]!.view)).toBeGreaterThan(first.spent)
      expect(first.prompt.content).toEqual(prompts[0]!.content.slice(0, first.prompt.content.length))
      yield* turn("Again")
      expect(yield* catalog(session)).toEqual(updated)
      expect(prompts[0]!.content).toEqual(prompts[1]!.content.slice(0, prompts[0]!.content.length))
      expect((yield* Effect.flip(tools.execute("skill", { name: denied }))).message).toContain("Denied skill")
      expect((yield* Effect.flip(turn(`/skill:${denied}`))).message).toContain("Denied skill")
      expect(prompts).toHaveLength(2)
      const fresh = yield* sessions.create
      yield* loop.runTurn({ session: fresh, model: model("small"), text: "Review" })
      const freshNames = names(yield* catalog(fresh))
      expect(freshNames).toContain("aaa-new")
      for (const name of [deleted, disabled, denied]) expect(freshNames).not.toContain(name)
      expect((yield* session.records).filter(({ type }) => type === compactionRecord)).toHaveLength(0)
    })),
  15000
)

for (const trigger of ["proactive", "overflow"] as const) {
  test(
    `large catalog rebuild after ${trigger} compaction checks the complete refreshed request`,
    () =>
      run(Effect.gen(function*() {
        const { populate, open } = yield* fixture()
        yield* populate
        let rejectRefreshedCatalog = trigger === "overflow"
        // A non-additive estimator demonstrates why refreshed requests need a full capacity check.
        const { llm, loop, sessions, requests, meter } = yield* open({
          estimate: (text) =>
            rejectRefreshedCatalog && text.includes("<history-summary>") && text.includes("Available skill:")
              ? 20000
              : Buffer.byteLength(text) / 4
        })
        let summaries = 0
        const prompts: Array<Prompt.Prompt> = []
        const provider = yield* LanguageModel.make({
          generateText: () =>
            Effect.sync(() => {
              summaries++
              return [{ type: "text", text: "Earlier evidence retained." }, {
                type: "finish",
                reason: "stop",
                usage: { inputTokens: {}, outputTokens: {} }
              }]
            }),
          streamText: ({ prompt }) =>
            modelStream(Effect.gen(function*() {
              prompts.push(prompt)
              if (trigger === "overflow" && prompts.length === 2) {
                return yield* new AiError.AiError({
                  module: "test",
                  method: "streamText",
                  reason: new AiError.InvalidRequestError({
                    metadata: { test: { errorCode: "context_length_exceeded" } }
                  })
                })
              }
              return [{ type: "text-delta", id: "answer", delta: "Done" }]
            }))
        })
        yield* llm.registerProvider(model("large").providerId, () => Effect.succeed(provider), {
          models: [{ id: model("large").id, maxInputTokens: 10000 }, { id: model("small").id, maxInputTokens: 1600 }]
        })
        const session = yield* sessions.create
        yield* loop.runTurn({
          session,
          model: model("large"),
          text: "Earlier evidence. " + "payload ".repeat(trigger === "proactive" ? 1000 : 50)
        })
        const initial = yield* catalog(session)
        expect(names(initial).length).toBeGreaterThan(10)
        yield* loop.runTurn({ session, model: model(trigger === "proactive" ? "small" : "large"), text: "Continue" })
        expect(summaries).toBe(1)
        expect(prompts).toHaveLength(trigger === "proactive" ? 2 : 3)
        const last = prompts.at(-1)!
        expect(JSON.stringify(last)).toContain("Earlier evidence retained.")
        const request = requests.at(-1)!
        expect((yield* meter.measure({ ...request, prompt: last })).total).toBeLessThanOrEqual(
          request.view.capacity.available
        )
        const visible = yield* catalog(session)
        const allCatalog = (yield* session.history).filter((event) =>
          event.kind === "context" && event.source === "skill-catalog"
        )
        expect((yield* session.records).filter(({ type }) => type === compactionRecord)).toHaveLength(1)
        if (trigger === "proactive") {
          expect(visible).toHaveLength(1)
          expect(names(visible).length).toBeGreaterThan(0)
          expect(names(visible).length).toBeLessThan(names(initial).length)
          expect(yield* cost(visible, request.view)).toBeLessThanOrEqual(32)
          expect(allCatalog).toHaveLength(2)
        } else {
          expect(visible).toEqual([])
          expect(allCatalog).toEqual(initial)
          expect(JSON.stringify(last)).not.toContain("Available skill:")
          rejectRefreshedCatalog = false
          yield* loop.runTurn({ session, model: model("large"), text: "Again" })
          const rebuilt = yield* catalog(session)
          expect(names(rebuilt)).toEqual(names(initial))
          expect(yield* cost(rebuilt, requests.at(-1)!.view)).toBeLessThanOrEqual(200)
        }
      })),
    15000
  )
}
