import { Plugin } from "@etsc/core"
import { type Effect, Schema } from "effect"

export class NotesError extends Schema.TaggedError<NotesError>()("NotesError", {
  operation: Schema.String,
  cause: Schema.Defect()
}) {}

export const Notes = Plugin.service("example/notes")<{
  readonly save: (key: string, text: string) => Effect.Effect<void, NotesError>
  readonly get: (key: string) => Effect.Effect<string | null, NotesError>
}>()
