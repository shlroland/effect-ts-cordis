import { Llm, SystemPrompt, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { LanguageModel, Prompt } from "effect/ai"
import { join } from "node:path"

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
      yield* llm.registerProvider("test", (name) => {
        expect(name).toBe("test-model")
        return Effect.succeed(model)
      })

      const selection = { provider: "test", model: "test-model" }
      const instructions = yield* systemPrompt.assemble(selection)
      const response = yield* llm.generate({
        ...selection,
        prompt: Prompt.prependSystem(Prompt.make("Uppercase hello."), instructions),
        tools: yield* tools.list
      })
      expect(response.toolCalls).toMatchObject([{ id: "call-1", name: "uppercase", params: { text: "hello" } }])
      expect(response.toolResults).toEqual([])
    }))

    expect(yield* systemPrompt.assemble()).toBe(base)
    const error = yield* llm.generate({ provider: "test", model: "test-model", prompt: "hello" }).pipe(Effect.flip)
    expect(error).toMatchObject({ _tag: "LlmError", message: "Unknown provider: test" })
  })))
})
