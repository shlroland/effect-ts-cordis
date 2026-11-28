import { applyPatches, decodePatches, InvalidPatch, type PatchResult } from "@etsc/host"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

const entry = (id: string, extra?: Record<string, unknown>) => ({ id, name: id, ...extra })

const insert = (...entries: ReadonlyArray<Record<string, unknown>>) => [{ insert: entries }]

const compose = (...layers: ReadonlyArray<unknown>): PatchResult =>
  layers.reduce<PatchResult>(
    ({ entries, warnings }, layer) => {
      const applied = applyPatches(entries, Effect.runSync(decodePatches(layer)))
      return { entries: applied.entries, warnings: [...warnings, ...applied.warnings] }
    },
    { entries: [], warnings: [] }
  )

describe("applyPatches", () => {
  test("inserts entries and lets a later layer replace config wholesale", () => {
    const composed = compose(
      insert(entry("storage", { config: { root: "first", keep: true } }), entry("timer")),
      [{ id: "storage", config: { root: "second" } }]
    )

    expect(composed.warnings).toEqual([])
    expect(composed.entries).toEqual([
      entry("storage", { config: { root: "second" } }),
      entry("timer")
    ])
  })

  test("skips a missing id, a name mismatch, a duplicate, and a group insert", () => {
    const composed = compose(
      insert(entry("storage", { config: { root: "first" } })),
      [
        { id: "missing", disabled: true },
        { id: "storage", name: "other", disabled: true },
        { insert: [entry("storage"), entry("extra")] },
        { id: "group", insert: [entry("child")] }
      ]
    )

    expect(composed.entries).toEqual([
      entry("storage", { config: { root: "first" } }),
      entry("extra")
    ])
    expect(composed.warnings.map((warning) => warning._tag)).toEqual([
      "MissingEntry",
      "NameMismatch",
      "DuplicateId",
      "GroupInsertUnsupported"
    ])
  })

  test("rejects fields the loader does not apply yet", () => {
    const error = Effect.runSync(Effect.flip(decodePatches([
      { id: "storage", inject: ["loader"] }
    ])))
    expect(error).toBeInstanceOf(InvalidPatch)
    expect(error.message).toContain("inject")
  })
})
