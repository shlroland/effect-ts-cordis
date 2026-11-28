import { Effect, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { parse } from "yaml"

const EntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Schema.Boolean)
})

const InsertSchema = Schema.TaggedStruct("insert", {
  id: Schema.optionalKey(Schema.String),
  insert: Schema.Array(EntrySchema)
})

const OverrideSchema = Schema.TaggedStruct("override", {
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Schema.Boolean)
})

const PatchList = Schema.Array(Schema.Union([InsertSchema, OverrideSchema]))

export type Entry = typeof EntrySchema.Type
export type Patch = typeof InsertSchema.Type | typeof OverrideSchema.Type

export class InvalidPatch extends Schema.TaggedError<InvalidPatch>()("InvalidPatch", {
  message: Schema.String
}) {}

export class PatchFileError extends Schema.TaggedError<PatchFileError>()("PatchFileError", {
  path: Schema.String,
  message: Schema.String
}) {}

export type PatchWarning =
  | { readonly _tag: "MissingEntry"; readonly id: string }
  | { readonly _tag: "NameMismatch"; readonly id: string; readonly expected: string; readonly actual: string }
  | { readonly _tag: "DuplicateId"; readonly id: string }
  | { readonly _tag: "GroupInsertUnsupported"; readonly id: string }

export interface PatchResult {
  readonly entries: ReadonlyArray<Entry>
  readonly warnings: ReadonlyArray<PatchWarning>
}

const insertKeys = new Set(["insert", "id"])
const overrideKeys = new Set(["id", "name", "config", "disabled"])

const isRecord = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input)

const extraKeys = (input: Record<string, unknown>, allowed: ReadonlySet<string>) =>
  Object.keys(input).filter((key) => !allowed.has(key))

const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)

const tagPatch = (input: Record<string, unknown>) =>
  "insert" in input ? { ...input, _tag: "insert" as const } : { ...input, _tag: "override" as const }

export const decodePatches = (input: unknown) =>
  Effect.gen(function*() {
    if (!Array.isArray(input)) {
      return yield* new InvalidPatch({ message: "patch document must be a list" })
    }
    const tagged = []
    for (const item of input) {
      if (!isRecord(item)) {
        return yield* new InvalidPatch({ message: "patch item must be an object" })
      }
      const extra = extraKeys(item, "insert" in item ? insertKeys : overrideKeys)
      if (extra.length > 0) {
        return yield* new InvalidPatch({ message: `unsupported patch field: ${extra.join(", ")}` })
      }
      tagged.push(tagPatch(item))
    }
    return yield* Schema.decodeUnknownEffect(PatchList)(tagged).pipe(
      Effect.mapError((error) => new InvalidPatch({ message: messageOf(error) }))
    )
  })

export const readPatchFile = Effect.fnUntraced(function*(path: string) {
  const text = yield* Effect.tryPromise({
    try: () => readFile(path, "utf8"),
    catch: (cause) => new PatchFileError({ path, message: messageOf(cause) })
  })
  const parsed = yield* Effect.try({
    try: () => parse(text),
    catch: (cause) => new PatchFileError({ path, message: messageOf(cause) })
  })
  if (parsed == null) {
    return yield* new PatchFileError({ path, message: "patch file is empty" })
  }
  return yield* decodePatches(parsed).pipe(
    Effect.mapError((error) => new PatchFileError({ path, message: error.message }))
  )
})

const withOverride = (entry: Entry, patch: typeof OverrideSchema.Type): Entry => {
  const config = patch.config === undefined ? entry.config : patch.config
  const disabled = patch.disabled === undefined ? entry.disabled : patch.disabled
  return {
    id: entry.id,
    name: patch.name ?? entry.name,
    ...(config === undefined ? {} : { config }),
    ...(disabled === undefined ? {} : { disabled })
  }
}

export const applyPatches = (entries: ReadonlyArray<Entry>, patches: ReadonlyArray<Patch>): PatchResult => {
  const warnings: Array<PatchWarning> = []
  const next = [...entries]

  for (const patch of patches) {
    if (patch._tag === "insert") {
      if (patch.id !== undefined) {
        warnings.push({ _tag: "GroupInsertUnsupported", id: patch.id })
        continue
      }
      for (const entry of patch.insert) {
        if (next.some((item) => item.id === entry.id)) {
          warnings.push({ _tag: "DuplicateId", id: entry.id })
          continue
        }
        next.push(entry)
      }
      continue
    }

    const index = next.findIndex((entry) => entry.id === patch.id)
    const target = next[index]
    if (target === undefined) {
      warnings.push({ _tag: "MissingEntry", id: patch.id })
      continue
    }
    if (patch.name !== undefined && patch.name !== target.name) {
      warnings.push({
        _tag: "NameMismatch",
        id: patch.id,
        expected: target.name,
        actual: patch.name
      })
      continue
    }
    next[index] = withOverride(target, patch)
  }

  return { entries: next, warnings }
}
