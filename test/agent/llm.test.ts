import {
  Agents,
  Llm,
  llmPlugin,
  type LlmProvider,
  Model,
  Provider,
  SystemPrompt,
  Tools,
  withOutput
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { ContextCompaction } from "@etsc/context-compaction"
import { App, Instance } from "@etsc/core"
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Stream } from "effect"
import { AiError, LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"
import { modelStream } from "./model-stream.ts"

const ref = Model.make({ providerId: "test", id: "test-model" })
const localProfile = join(import.meta.dir, "fixtures/local-provider")
const emptyConfig = ConfigProvider.layer(ConfigProvider.fromUnknown({}))

const reply = (text: string): LlmProvider => () =>
  LanguageModel.make({
    generateText: () => Effect.succeed([{ type: "text", text }]),
    streamText: () => modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: text }]))
  })

const launchLlm = Effect.fnUntraced(function*(plugin: ReturnType<typeof llmPlugin> = llmPlugin()) {
  const { registry } = yield* App.launch(plugin)
  return yield* registry.get(Llm)
})

test("output limits require provider support and respect the selected model's ceiling", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const llm = yield* launchLlm()
    const calls: Array<Parameters<LlmProvider>> = []
    const provider: LlmProvider = (...args) => {
      calls.push(args)
      return reply("OK")(...args)
    }
    const request = { model: ref, prompt: "Hello" }
    const models = [{ id: ref.id, maxOutputTokens: 64 }]
    yield* Effect.scoped(Effect.gen(function*() {
      yield* llm.registerProvider(ref.providerId, provider, { models })
      const fail = yield* Effect.flip(llm.generate({ ...request, maxOutputTokens: 64 }))
      expect(fail.message).toBe("Provider does not support maxOutputTokens: test")
      expect(fail.reason).toBeUndefined()
      expect(calls).toHaveLength(0)
    }))

    yield* llm.registerProvider(ref.providerId, provider, { models, supportsMaxOutputTokens: true })
    for (const maxOutputTokens of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 65]) {
      const capped = { ...request, maxOutputTokens }
      const message = maxOutputTokens === 65
        ? "maxOutputTokens 65 exceeds the limit of 64 for test/test-model"
        : "maxOutputTokens must be a positive safe integer"
      expect(yield* Effect.flip(llm.generate(capped))).toMatchObject({ _tag: "LlmError", message })
      expect(yield* llm.stream(capped).pipe(Stream.runDrain, Effect.flip)).toMatchObject({ _tag: "LlmError", message })
    }
    expect(calls).toHaveLength(0)
    const unlisted = { ...ref, id: Model.Id.make("unlisted") }
    yield* llm.generate(request)
    yield* llm.generate({ ...request, maxOutputTokens: 64 })
    yield* llm.generate({ ...request, model: { ...unlisted, reasoningEffort: "high" }, maxOutputTokens: 65 })
    expect(calls).toEqual([
      [ref.id],
      [ref.id, { maxOutputTokens: 64 }],
      [unlisted.id, { maxOutputTokens: 65, reasoningEffort: "high" }]
    ])
  }))))

test("listing a catalog reads an immutable snapshot without calling the provider", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const llm = yield* launchLlm()
    const chat = { id: ref.id, contextWindow: 4096, reasoningEfforts: ["high"] }
    const models = [chat]
    yield* llm.registerProvider(ref.providerId, () => Effect.die("unexpected provider call"), { models })
    chat.contextWindow = 1
    chat.reasoningEfforts.push("low")
    models.length = 0

    const catalog = yield* llm.listModels(ref.providerId)
    expect(catalog).toStrictEqual([{ id: ref.id, contextWindow: 4096, reasoningEfforts: ["high"] }])
    expect(Object.isFrozen(catalog)).toBe(true)
    expect(Object.isFrozen(catalog[0])).toBe(true)
    expect(Object.isFrozen(catalog[0]?.reasoningEfforts)).toBe(true)
  })))
})

test("invalid catalogs fail registration with the schema cause and leave the route available", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const llm = yield* launchLlm()
    const list = llm.listModels(ref.providerId)
    const models = [{ id: ref.id }, { id: ref.id, contextWindow: 4096 }]
    const invalid = yield* Effect.flip(llm.registerProvider(ref.providerId, reply("invalid"), { models }))
    expect(invalid._tag).toBe("LlmError")
    expect(invalid.message).toContain("Duplicate model ID")
    expect(invalid.cause).toMatchObject({ _tag: "SchemaError" })
    expect(invalid.reason).toBeUndefined()
    expect(yield* Effect.flip(list)).toMatchObject({ _tag: "LlmError", message: "Unknown provider: test" })

    yield* llm.registerProvider(ref.providerId, reply("legacy"))
    expect(yield* list).toStrictEqual([])
    expect((yield* llm.generate({ model: ref, prompt: "Hello." })).text).toBe("legacy")
  })))
})

test("apps launched from the same plugin own independent provider routes", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const plugin = llmPlugin()
    const first = yield* launchLlm(plugin)
    const request = { model: ref, prompt: "Hello." }
    const models = [{ id: ref.id, name: "First" }]
    yield* first.registerProvider(ref.providerId, reply("first"), { models })

    yield* Effect.scoped(Effect.gen(function*() {
      const second = yield* launchLlm(plugin)
      yield* second.registerProvider(ref.providerId, reply("second"))
      expect(yield* first.listModels(ref.providerId)).toStrictEqual(models)
      expect(yield* second.listModels(ref.providerId)).toStrictEqual([])
      expect((yield* first.generate(request)).text).toBe("first")
      expect((yield* second.generate(request)).text).toBe("second")
    }))

    expect((yield* first.generate(request)).text).toBe("first")
  })))
})

test("closing a rejected duplicate registration leaves the original provider bound", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const llm = yield* launchLlm()
    const request = { model: ref, prompt: "Hello." }
    const models = [{ id: ref.id }]
    yield* llm.registerProvider(ref.providerId, reply("original"), { models })
    yield* Effect.scoped(Effect.gen(function*() {
      const duplicate = yield* Effect.flip(llm.registerProvider(ref.providerId, reply("duplicate")))
      expect(duplicate).toMatchObject({ _tag: "LlmError", message: "Provider already registered: test" })
      expect((yield* llm.generate(request)).text).toBe("original")
    }))
    expect(yield* llm.listModels(ref.providerId)).toStrictEqual(models)
    expect((yield* llm.generate(request)).text).toBe("original")
  })))
})

test("a delayed stream resolves the current route each time it is consumed", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const llm = yield* launchLlm()
    const request = { model: ref, prompt: "Hello." }
    const list = llm.listModels(ref.providerId)
    const delayed = yield* Effect.scoped(Effect.gen(function*() {
      const models = [{ id: ref.id, name: "Old" }]
      yield* llm.registerProvider(ref.providerId, reply("old"), { models })
      expect(yield* list).toStrictEqual(models)
      return llm.stream(request)
    }))

    expect(yield* Effect.flip(list)).toMatchObject({ _tag: "LlmError", message: "Unknown provider: test" })
    expect(yield* Effect.flip(Stream.runDrain(delayed))).toMatchObject({
      _tag: "LlmError",
      message: "Unknown provider: test"
    })
    const models = [{ id: Model.Id.make("another-model") }]
    yield* llm.registerProvider(ref.providerId, reply("new"), { models })
    expect(yield* list).toStrictEqual(models)
    expect(yield* Stream.runCollect(delayed)).toMatchObject([
      { type: "text-delta", delta: "new" },
      { type: "finish", reason: "stop" }
    ])
    expect((yield* llm.generate(request)).text).toBe("new")
  })))
})

test("a TOML provider serves streaming chat and compaction until its plugin is disposed", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir: localProfile })
      const agents = yield* launched.registry.get(Agents)
      const compaction = yield* launched.registry.get(ContextCompaction)
      const llm = yield* launched.registry.get(Llm)
      const model = Model.make({ providerId: "company", id: "chat", reasoningEffort: "high" })
      expect(yield* llm.listModels(model.providerId)).toStrictEqual([{ id: model.id, reasoningEfforts: ["high"] }])
      const agent = yield* agents.create({ model })
      const deltas: Array<string> = []
      const reply = yield* agent.send("Review this change. ".repeat(30)).pipe(withOutput(({ text }) => {
        deltas.push(text)
      }))
      expect(deltas).toEqual(["chat ", "high"])
      expect(reply).toBe("chat high")

      const result = yield* compaction.compact(
        agent.session,
        { model, prompt: "" },
        { contextWindow: 4096, outputReserve: 256 }
      )
      expect(result).toMatchObject({ kind: "committed", commit: { summary: "summary brief" } })

      const provider = (yield* launched.root.children).find((child) => child.name === "local-models")
      if (!provider) throw new Error("missing local-models plugin")
      yield* Instance.dispose(provider)
      expect(yield* agents.get(agent.id)).toBe(agent)
      const missing = { _tag: "LlmError", message: "Unknown provider: company" }
      expect(yield* Effect.flip(llm.listModels(model.providerId))).toMatchObject(missing)
      expect(yield* Effect.flip(agent.send("Continue."))).toMatchObject(missing)
      const brief = Model.make({ providerId: "company", id: "brief" })
      expect(yield* Effect.flip(llm.generate({ model: brief, prompt: "Summarize." }))).toMatchObject(missing)
    })).pipe(Effect.provide(emptyConfig))
  )
})

test("a TOML provider can reject an unsupported model or effort on its own route", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir: localProfile })
      const llm = yield* launched.registry.get(Llm)
      const unknown = Model.make({ providerId: "company", id: "unknown" })
      expect(yield* Effect.flip(llm.generate({ model: unknown, prompt: "Summarize." }))).toMatchObject({
        _tag: "LlmError",
        message: "Unknown local model: unknown"
      })
      const unsupported = Model.make({ providerId: "company", id: "brief", reasoningEffort: "high" })
      expect(yield* Effect.flip(llm.generate({ model: unsupported, prompt: "Summarize." }))).toMatchObject({
        _tag: "LlmError",
        message: "Unsupported reasoning effort for brief"
      })
    })).pipe(Effect.provide(emptyConfig))
  )
})

test("the native profile assembles a prompt and returns model tool calls to its caller", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const llm = yield* launched.registry.get(Llm)
    const systemPrompt = yield* launched.registry.get(SystemPrompt)
    const tools = yield* launched.registry.get(Tools)
    const base = "You are a concise assistant."

    yield* Effect.scoped(Effect.gen(function*() {
      yield* systemPrompt.register({ name: "model", order: 20, text: ({ model }) => Effect.succeed(`Model: ${model}`) })
      yield* systemPrompt.register({ name: "instructions", order: 10, text: "Use the provided tools." })
      const model = yield* LanguageModel.make({
        generateText: ({ prompt, tools }) =>
          Effect.sync(() => {
            expect(prompt.content[0]).toMatchObject({
              role: "system",
              content: `${base}\n\nUse the provided tools.\n\nModel: test-model`
            })
            expect(tools.map(({ name }) => name)).toEqual(["uppercase"])
            return [{ type: "tool-call", id: "call-1", name: "uppercase", params: { text: "hello" } }]
          }),
        streamText: () => Stream.empty
      })
      yield* llm.registerProvider(ref.providerId, (name) => {
        expect(name).toBe(ref.id)
        return Effect.succeed(model)
      })
      const instructions = yield* systemPrompt.assemble({ provider: ref.providerId, model: ref.id })
      const response = yield* llm.generate({
        model: ref,
        prompt: Prompt.prependSystem(Prompt.make("Uppercase hello."), instructions),
        tools: yield* tools.list
      })
      expect(response.toolCalls).toMatchObject([{ id: "call-1", name: "uppercase", params: { text: "hello" } }])
      expect(response.toolResults).toEqual([])
    }))

    expect(yield* systemPrompt.assemble()).toBe(base)
    const error = yield* llm.generate({ model: ref, prompt: "hello" }).pipe(Effect.flip)
    expect(error).toMatchObject({ _tag: "LlmError", message: "Unknown provider: test" })
  })))
})

test("Llm normalizes provider failures and streamed error parts with the original cause", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const llm = yield* launched.registry.get(Llm)
    const overflow = new AiError.AiError({
      module: "test",
      method: "generateText",
      reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "context_length_exceeded" } } })
    })
    const invalid = new AiError.AiError({
      module: "test",
      method: "resolveModel",
      reason: new AiError.InvalidRequestError({ metadata: { test: { errorCode: "invalid_model" } } })
    })
    const streamError = { code: "context_length_exceeded", message: "The model context is full" }
    const model = yield* LanguageModel.make({
      generateText: () => Effect.fail(overflow),
      streamText: () => Stream.make({ type: "error", error: streamError })
    })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    yield* llm.registerProvider(Provider.Id.make("invalid"), () => Effect.fail(invalid))
    const request = { model: ref, prompt: "Continue." }

    const generated = yield* Effect.flip(llm.generate(request))
    expect(generated).toMatchObject({ _tag: "LlmError", reason: "context-overflow", message: overflow.message })
    expect(generated.cause).toBe(overflow)

    const streamed = yield* llm.stream(request).pipe(Stream.runDrain, Effect.flip)
    expect(streamed).toMatchObject({ _tag: "LlmError", reason: "context-overflow", message: streamError.message })
    expect(streamed.cause).toBe(streamError)

    const resolution = yield* llm.stream({
      ...request,
      model: { ...request.model, providerId: Provider.Id.make("invalid") }
    }).pipe(Stream.runDrain, Effect.flip)
    expect(resolution.reason).toBeUndefined()
    expect(resolution.cause).toBe(invalid)
  })))
})
