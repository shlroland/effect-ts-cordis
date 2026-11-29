import { applyPatches, decodePatches, InvalidPatch, type PatchResult } from "@etsc/loader"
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

  test("skips a missing id, a name mismatch, and an insert into a row that is not a group", () => {
    const composed = compose(
      insert(entry("storage", { config: { root: "first" } })),
      [
        { disabled: true },
        { id: "missing", disabled: true },
        { id: "storage", name: "other", disabled: true },
        { insert: [entry("storage"), entry("extra")] },
        { id: "storage", insert: [entry("child")] }
      ]
    )

    expect(composed.entries).toEqual([
      entry("storage", { config: { root: "first" } }),
      entry("storage"),
      entry("extra")
    ])
    expect(composed.warnings.map((warning) => warning._tag)).toEqual([
      "MissingId",
      "MissingEntry",
      "NameMismatch",
      "NotAGroup"
    ])
  })

  test("replaces inject wholesale and inserts into a group", () => {
    const composed = compose(
      insert(entry("tools", { group: true, config: [] })),
      [
        { id: "tools", inject: ["loader"] },
        { id: "tools", insert: [entry("tool-bash")] },
        { id: "tool-bash", disabled: true },
        { id: "tools", inject: { loader: { a: 1 } } }
      ]
    )

    expect(composed.warnings).toEqual([])
    expect(composed.entries).toEqual([
      entry("tools", {
        group: true,
        inject: { loader: { a: 1 } },
        config: [entry("tool-bash", { disabled: true })]
      })
    ])
  })

  test("rejects !!js outside config and disabled", () => {
    const error = Effect.runSync(Effect.flip(decodePatches([
      { id: "storage", inject: { __jsExpr: "1" } }
    ])))
    expect(error).toBeInstanceOf(InvalidPatch)
    expect(error.message).toContain("!!js")
  })
})
