import { ToolError, Tools } from "@etsc/agent-runtime"
import { Plugin } from "@etsc/core"
import { Effect, Schema } from "effect"
import { Notes } from "./Notes.ts"

export const NotesTools = Plugin.service("example/notes-tools")<{ readonly save: string; readonly get: string }>()
const Key = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))

export const NotesToolsLive = Plugin.effect(NotesTools, function*() {
  const notes = yield* Notes
  const tools = yield* Tools
  yield* tools.register({
    name: "save_note",
    description: "Save a note by key; overwrite an existing note with that key",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ key: Key, text: Schema.String })),
    run: ({ key, text }) =>
      notes.save(key, text).pipe(
        Effect.as("saved"),
        Effect.mapError((error) => new ToolError({ message: `Note storage failed: ${error.operation}` }))
      )
  })
  yield* tools.register({
    name: "get_note",
    description: "Read a note by key; return null when absent",
    inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ key: Key })),
    run: ({ key }) =>
      notes.get(key).pipe(
        Effect.mapError((error) => new ToolError({ message: `Note storage failed: ${error.operation}` }))
      )
  })
  return { save: "save_note", get: "get_note" }
}).pipe(Plugin.requires([Notes, Tools]))
