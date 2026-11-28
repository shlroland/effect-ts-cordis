import { applyPatches, decodePatches, InvalidPatch } from "@etsc/host"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

const decode = (input: unknown) => Effect.runSync(decodePatches(input))

describe("applyPatches", () => {
  test("inserts entries and lets a later layer replace config wholesale", () => {
    const base = decode([
      {
        insert: [
          { id: "storage", name: "storage", config: { root: "first", keep: true } },
          { id: "timer", name: "timer" }
        ]
      }
    ])
    const user = decode([
      { id: "storage", config: { root: "second" } }
    ])
    const composed = applyPatches(applyPatches([], base).entries, user)

    expect(composed.warnings).toEqual([])
    expect(composed.entries.find((entry) => entry.id === "storage")?.config).toEqual({ root: "second" })
    expect(composed.entries.find((entry) => entry.id === "timer")?.name).toBe("timer")
  })

  test("skips a missing id, a name mismatch, a duplicate, and a group insert", () => {
    const base = decode([
      { insert: [{ id: "storage", name: "storage", config: { root: "first" } }] }
    ])
    const user = decode([
      { id: "missing", disabled: true },
      { id: "storage", name: "other", disabled: true },
      { insert: [{ id: "storage", name: "storage" }, { id: "extra", name: "extra" }] },
      { id: "group", insert: [{ id: "child", name: "child" }] }
    ])
    const composed = applyPatches(applyPatches([], base).entries, user)

    expect(composed.entries.map((entry) => entry.id)).toEqual(["storage", "extra"])
    expect(composed.entries[0]?.disabled).toBeUndefined()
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
