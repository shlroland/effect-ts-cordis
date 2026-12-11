import { Plugin } from "@etsc/core"
import { Effect, Predicate } from "effect"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Notes, NotesError } from "./Notes.ts"

export const fileNotesPlugin = (directory: string) =>
  Plugin.effect(Notes, function*() {
    yield* Effect.tryPromise({
      try: () => mkdir(directory, { recursive: true }),
      catch: (cause) => new NotesError({ operation: "mkdir", cause })
    })
    const pathOf = (key: string) => join(directory, `${Buffer.from(key).toString("hex")}.txt`)
    return Notes.of({
      save: (key, text) =>
        Effect.tryPromise({
          try: () => writeFile(pathOf(key), text, "utf8"),
          catch: (cause) => new NotesError({ operation: "save", cause })
        }),
      get: (key) =>
        Effect.tryPromise({
          try: async () => {
            try {
              return await readFile(pathOf(key), "utf8")
            } catch (cause) {
              if (Predicate.hasProperty(cause, "code") && cause.code === "ENOENT") return null
              throw cause
            }
          },
          catch: (cause) => new NotesError({ operation: "get", cause })
        })
    })
  })
