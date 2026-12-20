import { App, Events, Plugin } from "@etsc/core"
import { Console, Effect } from "effect"
import { MemoryNotesLive } from "../services/MemoryNotes.ts"
import { Notes, type NotesError } from "../services/Notes.ts"

interface NoteEvents {
  readonly "note/saved": {
    readonly payload: { readonly key: string }
    readonly error: never
  }
}

const Audit = Plugin.service("example/note-audit")<{ readonly ready: true }>()
const AuditLive = Plugin.effect(Audit, function*() {
  const events = yield* Events.as<NoteEvents>()
  yield* events.on("note/saved", ({ key }) => Console.log(`Saved: ${key}`))
  return Audit.of({ ready: true })
})

const Notebook = Plugin.service("example/notebook")<{
  readonly save: (key: string, text: string) => Effect.Effect<void, NotesError>
}>()

const NotebookLive = Plugin.effect(Notebook, function*() {
  const notes = yield* Notes
  const events = yield* Events.as<NoteEvents>()
  const save = Effect.fn("Notebook.save")(function*(key: string, text: string) {
    yield* notes.save(key, text)
    yield* events.serial("note/saved", { key })
  })
  return { save }
}).pipe(Plugin.requires([Notes]))

const program = Effect.gen(function*() {
  const hub = yield* Events.make()
  const events = Events.typed<NoteEvents>(hub)
  yield* Effect.scoped(Effect.gen(function*() {
    const graph = Plugin.mergeAll(AuditLive, NotebookLive).pipe(Plugin.provide(MemoryNotesLive))
    const app = yield* App.launch(graph, { events: hub })
    const notebook = yield* app.registry.get(Notebook)
    yield* notebook.save("greeting", "hello etsc")
    yield* Console.log("Save and notification completed.")
  }))
  yield* events.serial("note/saved", { key: "after-close" })
  const listeners = yield* events.callbacks("note/saved", { key: "after-close" })
  yield* Console.log(`Listeners after close: ${listeners.length}`)
})

await Effect.runPromise(program)
