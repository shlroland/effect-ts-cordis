import { Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Effect } from "effect"
import assert from "node:assert/strict"
import { MemoryNotesLive } from "../services/MemoryNotes.ts"
import { Notes, type NotesError } from "../services/Notes.ts"
import { NotesTools, NotesToolsLive } from "../services/NotesTools.ts"

const Preview = Plugin.service("example/preview")<{
  readonly read: Effect.Effect<string | null, NotesError>
}>()

let activations = 0
const PreviewLive = Plugin.effect(Preview, function*() {
  const notes = yield* Notes
  activations++
  return { read: notes.get("greeting") }
}).pipe(Plugin.requires([Notes]))

const preview = PreviewLive.pipe(Plugin.provide(MemoryNotesLive))
const toolbox = NotesToolsLive.pipe(Plugin.provide(Plugin.mergeAll(MemoryNotesLive, toolsPlugin())))
const graph = Plugin.mergeAll(preview, toolbox)

const program = Effect.scoped(Effect.gen(function*() {
  assert.equal(graph.nodes.length, 4)
  assert.equal(activations, 0)
  yield* Console.log("Before launch:", graph.nodes.length, "nodes,", activations, "preview activations")

  const { registry } = yield* App.launch(graph)
  const names = yield* registry.get(NotesTools)
  const tools = yield* registry.get(Tools)
  const view = yield* registry.get(Preview)
  assert.equal(activations, 1)
  assert.equal(yield* view.read, null)
  yield* tools.execute(names.save, { key: "greeting", text: "hello etsc" })
  const text = yield* view.read
  assert.equal(text, "hello etsc")
  yield* Console.log("Preview:", text)
}))

await Effect.runPromise(program)
