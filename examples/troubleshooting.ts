import { App, Instance, Plugin, Registry } from "@etsc/core"
import { decodePatches, loadProfile, reloadProfile } from "@etsc/loader"
import { Cause, Console, Effect, Option, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { profileCatalog, Storage } from "./profile-plugins.ts"
import { MemoryNotesLive } from "./quickstart/services/MemoryNotes.ts"
import { Notes } from "./quickstart/services/Notes.ts"

const Reader = Plugin.service("example/reader")<{ readonly label: string }>()
const ReaderLive = Plugin.effect(Reader, [Notes], function*() {
  yield* Notes
  return { label: "ready" }
})
const cyclicNotes = MemoryNotesLive.pipe(Plugin.requires([Reader]))

assert.throws(() => Plugin.mergeAll(ReaderLive, cyclicNotes), (error) => {
  assert.ok(error instanceof Plugin.CircularDependency)
  Effect.runSync(Console.log(error._tag, error.path.join(" → ")))
  return true
})
const otherNotes = Plugin.effect(Notes, function*() {
  return Notes.of({ save: () => Effect.void, get: () => Effect.succeed(null) })
})
assert.throws(() => Plugin.mergeAll(MemoryNotesLive, otherNotes), Plugin.DuplicateProvide)
Effect.runSync(Console.log("DuplicateProvide", Notes.pluginKey))

const broken = Plugin.effect(Reader, function*() {
  return yield* Effect.fail({ _tag: "ReaderOffline" as const })
})
const inspect = Effect.fn("inspect")(function*(graph: typeof ReaderLive | typeof broken) {
  const root = yield* Effect.acquireRelease(Instance.use(graph), Instance.dispose)
  const [child] = yield* root.children
  assert.ok(child)
  const state = yield* child.states.pipe(
    Stream.filter((s) => Option.isSome(s.waitReason) || s.status === "Failed" || s.status === "Active"),
    Stream.runHead,
    Effect.timeout("2 seconds")
  )
  return Option.getOrThrow(state)
})

const program = Effect.gen(function*() {
  const pending = yield* Effect.scoped(inspect(ReaderLive)).pipe(Effect.provide(Registry.layer))
  assert.equal(pending.status, "Pending")
  yield* Console.log(pending.status, Option.getOrThrow(pending.waitReason))

  const failed = yield* Effect.scoped(inspect(broken)).pipe(Effect.provide(Registry.layer))
  const cause = Cause.squash(Option.getOrThrow(failed.failure))
  assert.deepEqual(cause, { _tag: "ReaderOffline" })
  yield* Console.log(failed.status, JSON.stringify(cause))

  const failure = yield* Effect.scoped(Effect.flip(App.launch(broken)))
  assert.ok(failure instanceof App.ChildFailed)
  yield* Console.log(failure._tag, failure.name, failure.status)

  const slow = Plugin.effect(Reader, function*() {
    yield* Effect.sleep("200 millis")
    return { label: "ready" }
  })
  const timeout = yield* Effect.scoped(Effect.flip(App.launch(slow, { within: "20 millis" })))
  assert.ok(timeout instanceof App.LaunchTimeout)
  yield* Console.log(timeout._tag, timeout.name, timeout.within)

  yield* Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(ReaderLive.pipe(Plugin.provide(MemoryNotesLive)))
    const notes = yield* app.registry.get(Notes)
    const conflict = yield* Effect.flip(app.registry.provide(Notes, notes))
    assert.ok(conflict instanceof Registry.ServiceAlreadyRegistered)
    yield* Console.log(conflict._tag, conflict.key)
    yield* Console.log("Fixed reader:", (yield* app.registry.get(Reader)).label)
  }))

  const settings = Schema.Struct({ root: Schema.String })
  const invalid = yield* Effect.flip(Schema.decodeUnknownEffect(settings)({ root: 42 }))
  assert.match(invalid.message, /root/)
  yield* Console.log(invalid._tag, invalid.message)

  const options = { catalog: profileCatalog() }
  const layers = yield* decodePatches([{ insert: [{ id: "storage", name: "storage", config: { root: "first" } }] }])
  const current = yield* loadProfile({ ...options, layers: [layers] })
  const bad = yield* decodePatches([{ id: "storage", config: { root: 42 } }])
  const rollback = yield* reloadProfile(current, { ...options, layers: [layers, bad] })
  const [entry] = rollback.rolledBack
  assert.ok(entry?.restored)
  assert.equal((yield* rollback.launched.registry.get(Storage)).root, "first")
  yield* Console.log("Rollback:", entry.id, "restored =", entry.restored)
  const fixed = yield* decodePatches([{ id: "storage", config: { root: "second" } }])
  const next = yield* reloadProfile(rollback, { ...options, layers: [layers, fixed] })
  assert.deepEqual(next.rolledBack, [])
  assert.equal((yield* next.launched.registry.get(Storage)).root, "second")
  yield* Console.log("Fixed storage: second")
})

await Effect.runPromise(Effect.scoped(program))
