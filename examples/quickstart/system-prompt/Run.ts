import { SystemPrompt, systemPromptPlugin } from "@etsc/agent-runtime"
import { App } from "@etsc/core"
import { Console, Effect } from "effect"
import assert from "node:assert/strict"

const config = {
  personaPrefix: "You are a notes assistant.",
  systemPrompt: "Quote note keys exactly.",
  personaSuffix: "Answer in one sentence. Model: {{model}}."
}

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(systemPromptPlugin(config))
  const prompt = yield* app.registry.get(SystemPrompt)
  const context = { sessionId: "review", provider: "deepseek", model: "deepseek-flash" }
  const base = yield* prompt.assemble(context)
  const readOnly = "This session is read-only. Do not request writes."
  const policy = "Confirm before overwriting a note."

  yield* Effect.scoped(Effect.gen(function*() {
    yield* prompt.register({
      name: "notes/session",
      order: 20,
      text: ({ sessionId }) => Effect.succeed(sessionId === "review" ? readOnly : "")
    })
    yield* prompt.register({ name: "notes/overwrite", order: 10, text: policy })

    const review = yield* prompt.assemble(context)
    const edit = yield* prompt.assemble({ ...context, sessionId: "edit" })
    assert.ok(review.includes([policy, readOnly].join("\n\n")))
    assert.equal(edit, review.replace(readOnly + "\n\n", ""))
    yield* Console.log(review)
  }))

  assert.equal(yield* prompt.assemble(context), base)
  yield* Console.log("After scope close: original prompt restored.")
}))

await Effect.runPromise(program)
