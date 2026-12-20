import { Registry } from "@etsc/core"
import { Console, Context, Effect } from "effect"
import assert from "node:assert/strict"
import { Notes } from "../services/Notes.ts"

const memoryNotes = (greeting: string) => {
  const entries = new Map([["greeting", greeting]])
  return Notes.of({
    get: (key) => Effect.sync(() => entries.get(key) ?? null),
    save: (key, text) =>
      Effect.sync(() => {
        entries.set(key, text)
      })
  })
}

const read = Effect.gen(function*() {
  const notes = yield* Notes
  return yield* notes.get("greeting")
})

const program = Effect.gen(function*() {
  const registry = yield* Registry.make
  const first = memoryNotes("first")
  const generation = yield* registry.provide(Notes, first)
  const context = Context.make(Notes, yield* registry.get(Notes))
  const original = read.pipe(Effect.provide(context))
  assert.equal(yield* original, "first")

  yield* registry.unregister(Notes)
  const missing = yield* Effect.flip(registry.get(Notes))
  assert.ok(missing instanceof Registry.ServiceNotFound)
  yield* Console.log("Withdrawn:", missing._tag)

  const replacement = yield* registry.provide(Notes, memoryNotes("second"))
  assert.ok(replacement > generation)
  const current = yield* registry.get(Notes)
  const oldValue = yield* original
  const newValue = yield* read.pipe(Effect.provideService(Notes, current))
  assert.equal(oldValue, "first")
  assert.equal(newValue, "second")
  yield* Console.log("Original context:", oldValue)
  yield* Console.log("New binding:", newValue)

  yield* first.save("greeting", "edited")
  assert.equal(yield* original, "edited")
  assert.equal(yield* current.get("greeting"), "second")
  yield* Console.log("Original context after edit:", yield* original)
})

await Effect.runPromise(program)
