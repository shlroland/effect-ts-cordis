import { ToolError, type ToolEvents, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { Console, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { MemoryNotesLive } from "../services/MemoryNotes.ts"
import { Notes } from "../services/Notes.ts"

const Input = Schema.Struct({
  key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  text: Schema.String
})

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(Plugin.mergeAll(MemoryNotesLive, toolsPlugin()))
  const tools = yield* app.registry.get(Tools)
  const notes = yield* app.registry.get(Notes)
  const events = Events.typed<ToolEvents>(app.events)
  const name = "save_note"
  const input = { key: "greeting", text: "hello etsc" }

  const snapshot = yield* Effect.scoped(Effect.gen(function*() {
    yield* tools.register({
      name,
      description: "Save a note by key. Overwrites the existing note. The key system is reserved.",
      inputSchema: Schema.toStandardSchemaV1(Input),
      beforeRun: ({ key }) => key === "system" ? Effect.fail(new ToolError({ message: "Reserved key" })) : Effect.void,
      run: ({ key, text }) =>
        notes.save(key, text).pipe(
          Effect.as("saved"),
          Effect.mapError(() => new ToolError({ message: "Could not save note" }))
        )
    })
    yield* Console.log("Registered:", (yield* tools.list).map((tool) => tool.name).join(", "))

    const invalid = yield* Effect.flip(tools.execute(name, { ...input, key: "" }))
    assert.match(invalid.message, /Invalid input/)
    assert.equal(yield* notes.get(""), null)
    yield* Console.log("Empty key rejected")

    const reserved = yield* Effect.flip(tools.execute(name, { ...input, key: "system" }))
    assert.equal(reserved.message, "Reserved key")
    assert.equal(yield* notes.get("system"), null)
    yield* Console.log(reserved.message)

    yield* Effect.scoped(Effect.gen(function*() {
      yield* events.on(
        "etsc/tools/pre-execute",
        (call) => call.name === name ? Effect.fail(new ToolError({ message: "Read-only mode" })) : Effect.void
      )
      const denied = yield* Effect.flip(tools.execute(name, input))
      assert.equal(denied.message, "Read-only mode")
      assert.equal(yield* notes.get(input.key), null)
      yield* Console.log(denied.message)
    }))

    const result = yield* tools.execute(name, input)
    assert.equal(result, "saved")
    assert.equal(yield* notes.get(input.key), input.text)
    yield* Console.log("Write:", result)
    return yield* tools.snapshot
  }))

  assert.equal((yield* tools.list).length, 0)
  const missing = yield* Effect.flip(tools.execute(name, input))
  assert.equal(missing.message, "Unknown tool: save_note")
  yield* Console.log(missing.message)
  const stale = yield* Effect.flip(snapshot.execute(name, { ...input, text: "stale" }))
  assert.ok(stale instanceof ToolError)
  assert.equal(yield* notes.get(input.key), input.text)
  yield* Console.log("Old snapshot rejected")
}))

await Effect.runPromise(program)
