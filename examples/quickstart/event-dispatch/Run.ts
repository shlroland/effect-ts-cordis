import { Events } from "@etsc/core"
import { Console, Deferred, Effect, Exit, Scope } from "effect"
import assert from "node:assert/strict"

interface NoteEvents {
  readonly "note/saved": { readonly payload: string; readonly error: never }
}

const program = Effect.gen(function*() {
  const events = yield* Events.make<NoteEvents>()
  const trace: Array<string> = []

  yield* Effect.scoped(Effect.gen(function*() {
    const audit = yield* Scope.fork(yield* Effect.scope)
    yield* events.on("note/saved", (key) =>
      Effect.gen(function*() {
        trace.push("close:" + key)
        yield* Scope.close(audit, Exit.void)
      }), { once: true })
    yield* events.on("note/saved", (key) =>
      Effect.sync(() => {
        trace.push("audit:" + key)
      })).pipe(Effect.provideService(Scope.Scope, audit))

    yield* events.serial("note/saved", "first")
    yield* events.serial("note/saved", "second")
    assert.deepEqual(trace, ["close:first"])
    yield* Console.log("Serial:", trace.join(" -> "))
  }))

  const started = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const finished = yield* Deferred.make<string>()
  yield* Effect.scoped(Effect.gen(function*() {
    yield* events.on("note/saved", (key) =>
      Effect.gen(function*() {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(resume)
        yield* Deferred.succeed(finished, key)
      }))
    yield* events.emit("note/saved", "third")
    yield* Deferred.await(started)
  }))

  const remaining = yield* events.callbacks("note/saved", "third")
  assert.equal(remaining.length, 0)
  assert.equal(yield* Deferred.isDone(finished), false)
  yield* Console.log("After close:", remaining.length, "listeners")
  yield* Deferred.succeed(resume, undefined)
  const key = yield* Deferred.await(finished)
  assert.equal(key, "third")
  yield* Console.log("Detached handler completed:", key)
})

await Effect.runPromise(program.pipe(Effect.timeout("5 seconds")))
