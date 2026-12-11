import { Plugin } from "@etsc/core"
import { Effect, Ref } from "effect"
import { Notes } from "./Notes.ts"

export const MemoryNotesLive = Plugin.effect(Notes, function*() {
  const entries = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
  return Notes.of({
    save: (key, text) => Ref.update(entries, (current) => new Map(current).set(key, text)),
    get: (key) => Ref.get(entries).pipe(Effect.map((current) => current.get(key) ?? null))
  })
})
