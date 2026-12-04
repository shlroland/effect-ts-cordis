import { Effect, Result, Schema, Stream } from "effect"
import { createInterface } from "node:readline"

class InputError extends Schema.TaggedError<InputError>()("InputError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

export const chatInTerminal = Effect.fnUntraced(function*<E extends { readonly message: string }>(
  title: string,
  runTurn: (text: string) => Effect.Effect<string, E>
) {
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
    process.stdout.write(`${title}. Enter /exit to quit.\n`)
    input.prompt()
  }
  yield* lines.pipe(
    Stream.map((line) => line.trim()),
    Stream.takeWhile((text) => text !== "/exit"),
    Stream.runForEach(Effect.fnUntraced(function*(text) {
      if (text !== "") {
        const reply = yield* Effect.result(runTurn(text))
        if (Result.isSuccess(reply)) {
          process.stdout.write(terminal ? `Assistant> ${reply.success}\n` : `${reply.success}\n`)
        } else {
          if (!terminal) return yield* Effect.fail(reply.failure)
          process.stderr.write(`${reply.failure.message}\n`)
        }
      }
      if (terminal) input.prompt()
    }))
  )
})

export function reportChatbotError(error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
