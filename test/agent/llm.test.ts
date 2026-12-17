import { Agents, Llm, Model, Provider, SystemPrompt, Tools, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { ContextCompaction } from "@etsc/context-compaction"
import { Instance } from "@etsc/core"
import { expect, test } from "bun:test"
import { ConfigProvider, Effect, Stream } from "effect"
import { AiError, LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"

const ref = Model.make({ providerId: "test", id: "test-model" })
const localProfile = join(import.meta.dir, "fixtures/local-provider")
const emptyConfig = ConfigProvider.layer(ConfigProvider.fromUnknown({}))

test("a TOML provider serves streaming chat and compaction until its plugin is disposed", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir: localProfile })
      const agents = yield* launched.registry.get(Agents)
      const compaction = yield* launched.registry.get(ContextCompaction)
      const llm = yield* launched.registry.get(Llm)
      const model = Model.make({ providerId: "company", id: "chat", reasoningEffort: "high" })
      const agent = yield* agents.create({ model })
      const deltas: Array<string> = []
      const reply = yield* agent.send("Review this change. ".repeat(30)).pipe(withOutput(({ text }) => {
        deltas.push(text)
      }))
      expect(deltas).toEqual(["chat ", "high"])
      expect(reply).toBe("chat high")

      const result = yield* compaction.compact(agent.session, { model, prompt: "" }, {
        contextWindow: 4096,
        outputReserve: 256
      })
      expect(result).toMatchObject({ kind: "committed", commit: { summary: "summary brief" } })

      const provider = (yield* launched.root.children).find((child) => child.name === "local-models")
      if (!provider) throw new Error("missing local-models plugin")
      yield* Instance.dispose(provider)
      expect(yield* agents.get(agent.id)).toBe(agent)
      const missing = { _tag: "LlmError", message: "Unknown provider: company" }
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
      const duplicate = yield* llm.registerProvider(ref.providerId, () => Effect.die("Duplicate replaced the provider"))
        .pipe(
          Effect.flip
        )
      expect(duplicate).toMatchObject({ _tag: "LlmError", message: "Provider already registered: test" })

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
