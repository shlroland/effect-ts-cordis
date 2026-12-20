import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai"
import { Agents, Llm, memorySessionPersistencePlugin, Model, plugin, Tools } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Config, Console, Effect, Schema } from "effect"
import { FetchHttpClient } from "effect/http"

const program = Effect.scoped(Effect.gen(function*() {
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))
  const app = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
  const tools = yield* app.registry.get(Tools)
  yield* tools.register({
    name: "uppercase",
    description: "Convert text to uppercase",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ text: Schema.String })),
    run: ({ text }) =>
      Effect.gen(function*() {
        const result = text.toUpperCase()
        yield* Console.log(`Tool uppercase: ${result}`)
        return result
      })
  })

  const llm = yield* app.registry.get(Llm)
  const ref = Model.make({ providerId: "deepseek", id: model })
  yield* llm.registerProvider(ref.providerId, (model) =>
    OpenAiLanguageModel.make({
      model,
      config: { store: false, reasoningModel: false, reasoning: { effort: "none" } }
    }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client)))

  const agents = yield* app.registry.get(Agents)
  const agent = yield* agents.create({ model: ref })
  const reply = yield* agent.send("Call the uppercase tool with hello etsc. Reply with only the tool result.")
  yield* Console.log("Agent:", reply)
  const history = yield* agent.session.history
  yield* Console.log("Session events:", history.map((event) => event.kind).join(", "))
}))

await Effect.runPromise(program.pipe(Effect.andThen(Console.log("Runtime closed."))))
