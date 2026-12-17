import { Llm, Model, Provider, SystemPrompt, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { AiError, LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"

const ref = Model.make({ providerId: "test", id: "test-model" })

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
