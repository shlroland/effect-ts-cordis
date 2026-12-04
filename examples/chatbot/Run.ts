import { OpenAiClient, OpenAiLanguageModel } from "@effect/ai-openai-compat"
import { AgentLoop, Llm, Sessions } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Config, Effect, Result, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { createInterface } from "node:readline"

class InputError extends Schema.TaggedError<InputError>()("InputError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

const chat = Effect.fnUntraced(function*(profile: Parameters<typeof boot>[0]) {
  const model = yield* Config.String("DEEPSEEK_MODEL").pipe(Config.withDefault("deepseek-flash"))
  const apiKey = yield* Config.Redacted("DEEPSEEK_API_KEY")
  const apiUrl = yield* Config.String("DEEPSEEK_BASE_URL").pipe(Config.withDefault("https://api.deepseek.com"))
  const client = yield* OpenAiClient.make({ apiKey, apiUrl }).pipe(Effect.provide(FetchHttpClient.layer))

  const { launched } = yield* boot(profile)
  const llm = yield* launched.registry.get(Llm)
  const loop = yield* launched.registry.get(AgentLoop)
  const sessions = yield* launched.registry.get(Sessions)
  yield* llm.registerProvider(
    "deepseek",
    (model) =>
      OpenAiLanguageModel.make({ model, config: { thinking: { type: "disabled" } } }).pipe(
        Effect.provideService(OpenAiClient.OpenAiClient, client)
      )
  )
  const session = yield* sessions.open

  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const input = yield* Effect.acquireRelease(
    Effect.sync(() => createInterface({ input: process.stdin, output: process.stdout, terminal, prompt: "You> " })),
    (input) => Effect.sync(() => input.close())
  )
  const lines = Stream.fromAsyncIterable(
    input,
    (cause) => new InputError({ message: "Could not read terminal input", cause })
  )
  if (terminal) {
    process.stdout.write(`Chatting with ${model}. Enter /exit to quit.\n`)
    input.prompt()
  }
  yield* lines.pipe(
    Stream.map((line) => line.trim()),
    Stream.takeWhile((text) => text !== "/exit"),
    Stream.runForEach(Effect.fnUntraced(function*(text) {
      if (text !== "") {
        const reply = yield* Effect.result(loop.runTurn({ session, text, provider: "deepseek", model }))
        if (Result.isSuccess(reply)) {
          process.stdout.write(terminal ? `Assistant> ${reply.success}\n` : `${reply.success}\n`)
        } else {
          if (!terminal) return yield* reply.failure
          process.stderr.write(`${reply.failure.message}\n`)
        }
      }
      if (terminal) input.prompt()
    }))
  )
})

export const runChatbot = (profile: Parameters<typeof boot>[0]) => Effect.runPromise(Effect.scoped(chat(profile)))

export function reportChatbotError(error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}

if (import.meta.main) {
  await runChatbot({ profileDir: import.meta.dir }).catch(reportChatbotError)
}
