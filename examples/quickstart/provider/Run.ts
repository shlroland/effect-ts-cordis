import { Llm, llmPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Effect, Stream } from "effect"
import { Model, ModelLive } from "../plugins/Model.ts"

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(ModelLive.pipe(Plugin.provide(llmPlugin())))
  const llm = yield* app.registry.get(Llm)
  const selection = yield* app.registry.get(Model)
  const request = { ...selection, prompt: "Reply with only the word hello." }

  if (process.argv.includes("--stream")) {
    yield* llm.stream(request).pipe(
      Stream.runForEach((part) =>
        part.type === "text-delta" ? Effect.sync(() => process.stdout.write(part.delta)) : Effect.void
      )
    )
    yield* Console.log()
  } else {
    const response = yield* llm.generate(request)
    yield* Console.log(response.text)
  }
}))

await Effect.runPromise(program)
