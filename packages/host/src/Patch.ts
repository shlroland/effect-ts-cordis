import { Effect, FileSystem, Predicate, Schema } from "effect"
import { parseDocument, type ScalarTag } from "yaml"
import { JsExprSchema } from "./Expression.ts"
import { messageOf } from "./internal/error.ts"

// Only `config` and `disabled` take `!!js`. A JsExpr in any other field fails decoding.
const Disabled = Schema.Union([Schema.Boolean, JsExprSchema])

const EntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Disabled)
})

const InsertSchema = Schema.TaggedStruct("insert", {
  id: Schema.optionalKey(Schema.String),
  insert: Schema.Array(EntrySchema)
})

const OverrideSchema = Schema.TaggedStruct("override", {
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Disabled)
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

const extraKeys = (input: Record<PropertyKey, unknown>, allowed: ReadonlySet<string>) =>
  Object.keys(input).filter((key) => !allowed.has(key))

const tagPatch = (input: Record<PropertyKey, unknown>) =>
  "insert" in input ? { ...input, _tag: "insert" as const } : { ...input, _tag: "override" as const }

export const decodePatches = (input: unknown) =>
  Effect.gen(function*() {
    if (!Array.isArray(input)) {
      return yield* new InvalidPatch({ message: "patch document must be a list" })
    }
    const tagged = []
    for (const item of input) {
      if (!Predicate.isObject(item)) {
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

const jsTag: ScalarTag = {
  tag: "tag:yaml.org,2002:js",
  resolve: (source: string) => ({ __jsExpr: source })
}

// The DSH dialect: YAML 1.2 core schema plus `!!js`. An unknown tag is an error, not a warning.
const parseYaml = (text: string) => {
  const document = parseDocument(text, { schema: "core", customTags: [jsTag] })
  const [problem] = [...document.errors, ...document.warnings]
  if (Predicate.isNotUndefined(problem)) {
    throw problem
  }
  return Predicate.isNull(document.contents) ? undefined : document.toJS()
}

export const readPatchFile = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(path).pipe(
    Effect.mapError((cause) => new PatchFileError({ path, message: messageOf(cause) }))
  )
  const parsed = yield* Effect.try({
    try: () => parseYaml(text),
    catch: (cause) => new PatchFileError({ path, message: messageOf(cause) })
  })
  if (Predicate.isNullish(parsed)) {
    return yield* new PatchFileError({ path, message: "patch file is empty" })
  }
  return yield* decodePatches(parsed).pipe(
    Effect.mapError((error) => new PatchFileError({ path, message: error.message }))
  )
})

const withOverride = (entry: Entry, patch: typeof OverrideSchema.Type): Entry => {
  const config = Predicate.isUndefined(patch.config) ? entry.config : patch.config
  const disabled = Predicate.isUndefined(patch.disabled) ? entry.disabled : patch.disabled
  return {
    id: entry.id,
    name: patch.name ?? entry.name,
    ...(Predicate.isUndefined(config) ? {} : { config }),
    ...(Predicate.isUndefined(disabled) ? {} : { disabled })
  }
}

export const applyPatches = (entries: ReadonlyArray<Entry>, patches: ReadonlyArray<Patch>): PatchResult => {
  const warnings: Array<PatchWarning> = []
  const next = [...entries]

  for (const patch of patches) {
    if (patch._tag === "insert") {
      if (Predicate.isNotUndefined(patch.id)) {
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
    if (Predicate.isUndefined(target)) {
      warnings.push({ _tag: "MissingEntry", id: patch.id })
      continue
    }
    if (Predicate.isNotUndefined(patch.name) && patch.name !== target.name) {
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
