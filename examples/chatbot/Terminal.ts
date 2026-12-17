import { type Agents, type CreateAgentOptions, type OutputDelta, withOutput } from "@etsc/agent-runtime"
import { Effect, Result, Schema, Stream } from "effect"
import { createInterface } from "node:readline"

class InputError extends Schema.TaggedError<InputError>()("InputError", {
  message: Schema.String,
  cause: Schema.Defect()
}) {}

export const chatInTerminal = Effect.fnUntraced(function*<E extends { readonly message: string }>(
  title: string,
  runTurn: (text: string, onOutput: (delta: OutputDelta) => void) => Effect.Effect<string, E>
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
        let wroteText = false
        let reasoningOpen = false
        const closeReasoning = () => {
          if (reasoningOpen) process.stderr.write("\n")
          reasoningOpen = false
        }
        const writeOutput = (delta: OutputDelta) => {
          if (delta.text === "") return
          if (delta.type === "reasoning") {
            if (!reasoningOpen) process.stderr.write("Reasoning> ")
            process.stderr.write(delta.text)
            reasoningOpen = true
            return
          }
          closeReasoning()
          if (terminal && !wroteText) process.stdout.write("Assistant> ")
          process.stdout.write(delta.text)
          wroteText = true
        }
        const reply = yield* Effect.result(runTurn(text, writeOutput)).pipe(
          Effect.ensuring(Effect.sync(() => {
            closeReasoning()
            if (wroteText) process.stdout.write("\n")
          }))
        )
        if (Result.isSuccess(reply)) {
          if (!wroteText) {
            writeOutput({ type: "text", text: reply.success })
            if (wroteText) process.stdout.write("\n")
          }
        } else {
          if (!terminal) return yield* Effect.fail(reply.failure)
          process.stderr.write(`${reply.failure.message}\n`)
        }
      }
      if (terminal) input.prompt()
    }))
  )
})

export const chatWithAgent = Effect.fnUntraced(
  function*(agents: typeof Agents.Service, selection: CreateAgentOptions) {
    const agent = yield* agents.create(selection)
    yield* chatInTerminal(
      `Chatting with ${selection.model.id} (session ${agent.session.id})`,
      (text, onOutput) => agent.send(text).pipe(withOutput(onOutput))
    )
  },
  Effect.scoped
)

export function reportChatbotError(error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
