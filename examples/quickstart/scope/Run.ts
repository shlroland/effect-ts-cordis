import { Events } from "@etsc/core"
import { Console, Effect, Exit } from "effect"
import assert from "node:assert/strict"

interface NoteEvents {
  readonly "note/saved": { readonly payload: string; readonly error: never }
}

const program = Effect.gen(function*() {
  const events = Events.typed<NoteEvents>(yield* Events.make())
  const listeners = events.callbacks("note/saved", "greeting").pipe(Effect.map((items) => items.length))
  const report = (label: string) => listeners.pipe(Effect.flatMap((count) => Console.log(label, count)))
  const fail = process.argv.includes("--fail")

  const setup = Effect.gen(function*() {
    yield* Effect.addFinalizer(() => report("After removal:"))
    yield* events.on("note/saved", (key) => Console.log("Saved:", key))
    yield* Effect.addFinalizer(() => report("Before removal:"))
    yield* events.serial("note/saved", "greeting")
    if (fail) return yield* Effect.fail("setup failed")
  })

  const exit = yield* Effect.exit(Effect.scoped(setup))
  yield* Console.log("Exit:", exit._tag)
  yield* events.serial("note/saved", "after-close")
  assert.equal(yield* listeners, 0)
  assert.equal(Exit.isFailure(exit), fail)
})

await Effect.runPromise(program)
