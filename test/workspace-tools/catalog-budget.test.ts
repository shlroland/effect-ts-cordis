import {
  AgentEvents,
  AgentLoop,
  Agents,
  compactionRecord,
  type ContextBudgets,
  type ContextMessage,
  ContextMessages,
  Llm,
  Model,
  plugin as runtime,
  renderContextText,
  type Session,
  SessionManager,
  Tools
} from "@etsc/agent-runtime"
import { type CompactionOptions, contextCompactionWithMeter } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { TokenMeter, type TokenMeterOptions, tokenMeterPlugin } from "@etsc/token-meter"
import { skillsPlugin, workspacePlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, Exit, FileSystem, type Path, Scope } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"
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
  const write = Effect.fnUntraced(function*(name: string, description = "Review source and test results.") {
    const dir = join(cwd, ".agents", "skills", name)
    yield* fs.makeDirectory(dir, { recursive: true })
    yield* fs.writeFileString(
      join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\n---\nBody ${name}`
    )
    return dir
  })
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
      const requests: Array<{ model: Model.Ref; view: ContextBudgets.PrepareBudget; prompt: Prompt.Prompt }> = []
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
          requests.push({ model: step.request.model, view, prompt: Prompt.make(step.request.prompt) })
        }, Effect.orDie)
      )
      return { app, llm, loop, sessions, contexts, tools, meter, requests }
    }
  )
  return { fs, cwd, write, open }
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
