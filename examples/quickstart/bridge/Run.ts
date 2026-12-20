import { App, Cordis, Instance, Plugin, Registry } from "@etsc/core"
import { Console, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { awaitStatus } from "../../AwaitStatus.ts"
import { MemoryNotesLive } from "../services/MemoryNotes.ts"
import { Notes } from "../services/Notes.ts"

const LegacyReader = Plugin.service("example/legacy-reader")<{
  readonly read: (key: string) => Promise<string | null>
}>()

class ReadError extends Schema.TaggedError<ReadError>()("ReadError", { cause: Schema.Defect() }) {}

const Report = Plugin.service("example/note-report")<{
  readonly read: Effect.Effect<string | null, ReadError>
}>()

const ReportLive = Plugin.effect(Report, function*() {
  const reader = yield* LegacyReader
  return { read: Effect.tryPromise({ try: () => reader.read("greeting"), catch: (cause) => new ReadError({ cause }) }) }
}).pipe(Plugin.requires([LegacyReader]))

const program = Effect.scoped(Effect.gen(function*() {
  const host = yield* App.launch(MemoryNotesLive)
  const ctx = yield* Cordis.Context.from(host)
  const notes = yield* host.registry.get(Notes)
  yield* notes.save("greeting", "hello from native Notes")
  let released = 0

  const mountReader = () =>
    ctx.inject([Notes.pluginKey], (local) => {
      const service = local.get(Notes.pluginKey)
      assert.ok(service && typeof service === "object" && "get" in service && typeof service.get === "function")
      const notes = service as typeof Notes.Service
      local.provide(
        LegacyReader.pluginKey,
        LegacyReader.of({
          read: async (key) => {
            const task = notes.get(key)
            assert.ok(Effect.isEffect(task))
            const result: unknown = await Effect.runPromise(task)
            return Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(result)
          }
        })
      )
      local.effect(() => () => {
        released += 1
      })
    })

  const reader = mountReader()
  yield* awaitStatus(reader, "Active")
  const native = yield* Instance.use(ReportLive, {
    parent: host.root,
    settings: host.mountSettings,
    events: host.events
  }).pipe(Effect.provideService(Registry.Registry, host.registry))
  const reportInstance = (yield* native.children)[0]
  assert.ok(reportInstance)
  yield* awaitStatus(reportInstance, "Active")
  const report = yield* host.registry.get(Report)
  assert.equal(yield* report.read, "hello from native Notes")
  yield* Console.log("Native Report → Cordis reader → native Notes: hello from native Notes")

  yield* Effect.promise(() => reader.dispose())
  yield* awaitStatus(reportInstance, "Pending")
  assert.equal(released, 1)
  assert.equal(ctx.get(LegacyReader.pluginKey), undefined)
  yield* Console.log("Cordis reader disposed: native Report Pending, cleanup=1")

  yield* notes.save("greeting", "hello after remount")
  const replacement = mountReader()
  yield* awaitStatus(replacement, "Active")
  yield* awaitStatus(reportInstance, "Active")
  const updated = yield* host.registry.get(Report)
  assert.notEqual(updated, report)
  assert.equal(yield* updated.read, "hello after remount")
  yield* Console.log("Reader remounted: native Report Active, hello after remount")

  yield* Effect.promise(() => replacement.dispose())
  yield* awaitStatus(reportInstance, "Pending")
  assert.equal(released, 2)
  yield* Console.log("Final reader cleanup=2")
}))

await Effect.runPromise(program)
