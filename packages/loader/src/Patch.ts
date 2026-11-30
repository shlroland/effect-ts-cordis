import { Effect, FileSystem, Predicate, Schema } from "effect"
import { parseDocument, type ScalarTag } from "yaml"
import { isJsExpr, JsExprSchema } from "./Expression.ts"
import { messageOf } from "./internal/error.ts"

// Only `config` and `disabled` take `!!js`. A JsExpr in any other field fails decoding.
const Disabled = Schema.Union([Schema.Boolean, Schema.Null, JsExprSchema])
const NullableBoolean = Schema.Union([Schema.Boolean, Schema.Null])

const EntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Disabled),
  group: Schema.optionalKey(NullableBoolean),
  inject: Schema.optionalKey(Schema.Unknown),
  intercept: Schema.optionalKey(Schema.Unknown),
  isolate: Schema.optionalKey(Schema.Unknown)
})

// An inserted entry may omit `id`. `applyPatches` gives it a stable one, as the DSH patch composer does.
const InsertEntrySchema = Schema.Struct({
  ...EntrySchema.fields,
  id: Schema.optionalKey(Schema.String)
})

const InsertSchema = Schema.TaggedStruct("insert", {
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  insert: Schema.Array(InsertEntrySchema)
})

const OverrideSchema = Schema.TaggedStruct("override", {
  id: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  config: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Disabled),
  group: Schema.optionalKey(NullableBoolean),
  inject: Schema.optionalKey(Schema.Unknown),
  intercept: Schema.optionalKey(Schema.Unknown),
  isolate: Schema.optionalKey(Schema.Unknown)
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
  | { readonly _tag: "MissingId" }
  | { readonly _tag: "MissingEntry"; readonly id: string }
  | { readonly _tag: "NotAGroup"; readonly id: string }
  | { readonly _tag: "NameMismatch"; readonly id: string; readonly expected: string; readonly actual: string }

export interface PatchResult {
  readonly entries: ReadonlyArray<Entry>
  readonly warnings: ReadonlyArray<PatchWarning>
}

const insertKeys = new Set(["insert", "id", "name"])
const overrideKeys = new Set(["id", "name", "config", "disabled", "group", "inject", "intercept", "isolate"])
const entryKeys = overrideKeys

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
      if (misplacedJs(item, false)) {
        return yield* new InvalidPatch({ message: "!!js is only valid in config and disabled" })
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

/** `cordis.yml` is a list of entries, not a patch list. */
export const decodeEntries = (input: unknown) =>
  Effect.gen(function*() {
    if (!Array.isArray(input)) {
      return yield* new InvalidPatch({ message: "config file must be a list of entries" })
    }
    for (const item of input) {
      if (!Predicate.isObject(item)) {
        return yield* new InvalidPatch({ message: "entry must be an object" })
      }
      const extra = extraKeys(item, entryKeys)
      if (extra.length > 0) {
        return yield* new InvalidPatch({ message: `unsupported entry field: ${extra.join(", ")}` })
      }
      if (misplacedJs(item, false)) {
        return yield* new InvalidPatch({ message: "!!js is only valid in config and disabled" })
      }
    }
    return yield* Schema.decodeUnknownEffect(Schema.Array(EntrySchema))(input).pipe(
      Effect.mapError((error) => new InvalidPatch({ message: messageOf(error) }))
    )
  })

export const readEntryFile = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(path).pipe(
    Effect.mapError((cause) => new PatchFileError({ path, message: messageOf(cause) }))
  )
  const parsed = yield* Effect.try({
    try: () => parseYaml(text),
    catch: (cause) => new PatchFileError({ path, message: messageOf(cause) })
  })
  if (Predicate.isNullish(parsed)) {
    return yield* new PatchFileError({ path, message: "config file is empty" })
  }
  return yield* decodeEntries(parsed).pipe(
    Effect.mapError((error) => new PatchFileError({ path, message: error.message }))
  )
})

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

const isEntry = (value: unknown): value is Entry =>
  Predicate.isObject(value) && Predicate.isString(value.id) && Predicate.isString(value.name)

/** `!!js` may appear in `config` (anywhere inside it) and as `disabled`. A nested entry starts that rule over. */
const misplacedJs = (value: unknown, allow: boolean): boolean => {
  if (isJsExpr(value)) {
    return !allow
  }
  if (Array.isArray(value)) {
    return value.some((item) => misplacedJs(item, allow))
  }
  if (!Predicate.isObject(value)) {
    return false
  }
  const nested = allow && "id" in value && "name" in value
  return Object.entries(value).some(([key, item]) =>
    misplacedJs(item, nested ? key === "config" || key === "disabled" : allow || key === "config" || key === "disabled")
  )
}

type WorkingEntry = { -readonly [Key in keyof Entry]: Entry[Key] }

const cloneEntry = (entry: Entry): WorkingEntry => {
  if (entry.group !== true || !Array.isArray(entry.config)) {
    return { ...entry }
  }
  return {
    ...entry,
    config: entry.config.map((item) => isEntry(item) ? cloneEntry(item) : item)
  }
}

const buildMap = (entries: ReadonlyArray<unknown>, entryMap: Map<string, WorkingEntry>) => {
  for (const entry of entries) {
    if (!isEntry(entry)) {
      continue
    }
    entryMap.set(entry.id, entry)
    if (entry.group === true && Array.isArray(entry.config)) {
      buildMap(entry.config, entryMap)
    }
  }
}

/** The entries under `entries` leave the index, including the ones nested in groups. */
const unmount = (entries: ReadonlyArray<unknown>, entryMap: Map<string, WorkingEntry>) => {
  for (const entry of entries) {
    if (!isEntry(entry)) {
      continue
    }
    entryMap.delete(entry.id)
    if (entry.group === true && Array.isArray(entry.config)) {
      unmount(entry.config, entryMap)
    }
  }
}

/**
 * An id derived from where the entry lands, so one set of patches names the same entry on every composition. DSH draws
 * a random id and writes it back into the patch file. A reload here would otherwise remount every anonymous entry.
 */
const freshId = (parent: string, name: string, position: number, taken: (id: string) => boolean) => {
  const base = `${parent}/${name}#${position}`
  let id = base
  let attempt = 1
  while (taken(id)) {
    id = `${base}~${attempt}`
    attempt += 1
  }
  return id
}

/** Gives every entry in `list` that lacks an id one, nested groups included. `list` is mutated, so pass a copy. */
const ensureIds = (
  list: ReadonlyArray<unknown>,
  parent: string,
  start: number,
  entryMap: ReadonlyMap<string, WorkingEntry>,
  assigned: Set<string>
) => {
  list.forEach((item, position) => {
    if (!Predicate.isObject(item) || Array.isArray(item) || !Predicate.isString(item.name)) {
      return
    }
    const draft = item as { id?: unknown; name: string; group?: unknown; config?: unknown }
    let id = Predicate.isString(draft.id) ? draft.id : ""
    if (id.length === 0) {
      id = freshId(parent, draft.name, start + position, (taken) => entryMap.has(taken) || assigned.has(taken))
      draft.id = id
      assigned.add(id)
    }
    if (draft.group === true && Array.isArray(draft.config)) {
      ensureIds(draft.config, id, 0, entryMap, assigned)
    }
  })
}

const assignOverride = (target: WorkingEntry, patch: typeof OverrideSchema.Type): WorkingEntry => {
  const { _tag, id: _id, name, ...overrides } = patch
  void _tag
  void _id
  const next: Record<string, unknown> = { ...target }
  for (const [key, value] of Object.entries(overrides)) {
    if (Predicate.isUndefined(value)) {
      continue
    }
    // The result owns what it mounts, so a later patch cannot reach back into this one.
    next[key] = structuredClone(value)
  }
  if (Predicate.isNotUndefined(name)) {
    next.name = name
  }
  return next as WorkingEntry
}

export const applyPatches = (entries: ReadonlyArray<Entry>, patches: ReadonlyArray<Patch>): PatchResult => {
  const warnings: Array<PatchWarning> = []
  const next = entries.map(cloneEntry)
  const entryMap = new Map<string, WorkingEntry>()
  buildMap(next, entryMap)

  for (const patch of patches) {
    if (patch._tag === "insert") {
      if (Predicate.isNotUndefined(patch.id)) {
        const target = entryMap.get(patch.id)
        if (Predicate.isUndefined(target)) {
          warnings.push({ _tag: "MissingEntry", id: patch.id })
          continue
        }
        if (target.group !== true) {
          warnings.push({ _tag: "NotAGroup", id: patch.id })
          continue
        }
        const children = Array.isArray(target.config) ? [...target.config] : []
        const added = structuredClone(patch.insert)
        ensureIds(added, patch.id, children.length, entryMap, new Set())
        const mounted = added.filter(isEntry)
        target.config = [...children, ...mounted]
        buildMap(mounted, entryMap)
      } else {
        const added = structuredClone(patch.insert)
        ensureIds(added, "root", next.length, entryMap, new Set())
        const mounted = added.filter(isEntry)
        next.push(...mounted)
        buildMap(mounted, entryMap)
      }
      continue
    }

    if (Predicate.isUndefined(patch.id)) {
      warnings.push({ _tag: "MissingId" })
      continue
    }

    const target = entryMap.get(patch.id)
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
    const updated = assignOverride(target, patch)
    if (Predicate.isNotUndefined(patch.config)) {
      // The children this config replaces go away with it. The ones it supplies can be patched in turn.
      if (target.group === true && Array.isArray(target.config)) {
        unmount(target.config, entryMap)
      }
      if (updated.group === true && Array.isArray(updated.config)) {
        ensureIds(updated.config, patch.id, 0, entryMap, new Set())
        buildMap(updated.config, entryMap)
      }
    }
    const index = next.findIndex((entry) => entry === target)
    if (index >= 0) {
      next[index] = updated
    } else if (Predicate.isNotUndefined(updated)) {
      replaceNested(next, target, updated)
    }
    entryMap.set(patch.id, updated)
  }

  return { entries: next, warnings }
}

const replaceNested = (entries: Array<WorkingEntry>, target: WorkingEntry, updated: WorkingEntry) => {
  for (const entry of entries) {
    if (entry.group !== true || !Array.isArray(entry.config)) {
      continue
    }
    const index = entry.config.findIndex((item) => item === target)
    if (index >= 0) {
      const children = [...entry.config]
      children[index] = updated
      entry.config = children
      return
    }
    replaceNested(entry.config.filter(isEntry), target, updated)
  }
}
