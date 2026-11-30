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

  test("indexes the children a patch supplies as a group's config and forgets the ones it replaced", () => {
    const composed = compose(
      insert(entry("tools", { group: true, config: [entry("old", { config: { v: 1 } })] })),
      [
        { id: "tools", config: [entry("new", { config: { v: 2 } })] },
        { id: "new", config: { v: 3 } },
        { id: "old", config: { v: 9 } }
      ]
    )

    expect(composed.entries).toEqual([
      entry("tools", { group: true, config: [entry("new", { config: { v: 3 } })] })
    ])
    expect(composed.warnings).toEqual([{ _tag: "MissingEntry", id: "old" }])
  })

  test("indexes children nested inside the config a patch supplies", () => {
    const composed = compose(
      insert(entry("tools", { group: true, config: [] })),
      [
        { id: "tools", config: [entry("inner", { group: true, config: [entry("leaf")] })] },
        { id: "leaf", disabled: true }
      ]
    )

    expect(composed.warnings).toEqual([])
    expect(composed.entries).toEqual([
      entry("tools", {
        group: true,
        config: [entry("inner", { group: true, config: [entry("leaf", { disabled: true })] })]
      })
    ])
  })

  test("gives an inserted entry without an id the same id on every composition", () => {
    const layer = insert(
      { name: "timer" },
      { name: "timer" },
      { name: "tools", group: true, config: [{ name: "tool-bash" }] }
    )
    const first = compose(layer)
    const second = compose(layer)
    const ids = first.entries.map((item) => item.id)

    expect(first.warnings).toEqual([])
    expect(ids.every((id) => id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(second.entries.map((item) => item.id)).toEqual(ids)

    const group = first.entries[2]
    const child = Array.isArray(group?.config) ? group.config[0] : undefined
    expect(child).toMatchObject({ name: "tool-bash", id: expect.any(String) })
  })

  test("keeps an explicit id, and lets a later patch target an entry given an id by the first", () => {
    const first = compose(insert({ name: "timer" }, entry("storage")))
    const id = first.entries[0]?.id ?? ""
    const second = compose(
      insert({ name: "timer" }, entry("storage")),
      [{ id, config: { every: 1 } }]
    )

    expect(first.entries[1]?.id).toBe("storage")
    expect(second.warnings).toEqual([])
    expect(second.entries[0]).toMatchObject({ id, name: "timer", config: { every: 1 } })
  })

  test("copies what a patch supplies, so the result shares no object with the patch", () => {
    const patches = Effect.runSync(decodePatches([
      ...insert(entry("storage", { config: { root: "a" } }), entry("tools", { group: true, config: [] })),
      { id: "storage", config: { root: "b" } },
      { id: "tools", config: [entry("child", { config: { x: 1 } })] }
    ]))
    const applied = applyPatches([], patches)
    const [overrideStorage, overrideTools] = [patches[1], patches[2]]

    const storage = applied.entries[0]
    const tools = applied.entries[1]
    expect(storage?.config).not.toBe(
      overrideStorage && "config" in overrideStorage ? overrideStorage.config : undefined
    )
    expect(tools?.config).not.toBe(overrideTools && "config" in overrideTools ? overrideTools.config : undefined)
    expect(patches[0] && "insert" in patches[0] ? patches[0].insert[0]?.config : undefined).toEqual({ root: "a" })
  })

  test("rejects !!js outside config and disabled", () => {
    const error = Effect.runSync(Effect.flip(decodePatches([
      { id: "storage", inject: { __jsExpr: "1" } }
    ])))
    expect(error).toBeInstanceOf(InvalidPatch)
    expect(error.message).toContain("!!js")
  })
})
