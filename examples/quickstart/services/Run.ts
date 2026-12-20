import { Tools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Config, Console, Effect, Schema } from "effect"
import { fileNotesPlugin } from "./FileNotes.ts"
import { MemoryNotesLive } from "./MemoryNotes.ts"
import { NotesTools, NotesToolsLive } from "./NotesTools.ts"

const program = Effect.scoped(Effect.gen(function*() {
  const backend = yield* Config.String("NOTES_BACKEND").pipe(Config.withDefault("memory"))
  const selected = yield* Schema.decodeUnknownEffect(Schema.Literals(["memory", "file"]))(backend)
  const directory = yield* Config.String("NOTES_DIRECTORY").pipe(Config.withDefault(".notes"))
  const storage = selected === "file" ? fileNotesPlugin(directory) : MemoryNotesLive
  const graph = NotesToolsLive.pipe(Plugin.provide(Plugin.mergeAll(storage, toolsPlugin())))
  const { registry } = yield* App.launch(graph)
  const names = yield* registry.get(NotesTools)
  const tools = yield* registry.get(Tools)
  const action = yield* Schema.decodeUnknownEffect(Schema.Literals(["save", "get", "demo"]))(process.argv[2] ?? "demo")
  const key = process.argv[3] ?? "greeting"
  const text = process.argv[4] ?? "hello etsc"
  if (action !== "get") yield* Console.log("Save:", yield* tools.execute(names.save, { key, text }))
  if (action !== "save") yield* Console.log("Read:", yield* tools.execute(names.get, { key }))
}))

await Effect.runPromise(program)
