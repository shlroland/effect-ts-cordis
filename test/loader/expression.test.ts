import { Plugin } from "@etsc/core"
import {
  decodePatches,
  ExpressionError,
  layer,
  loadProfile,
  type Patch,
  PatchFileError,
  type PluginFactory,
  readPatchFile,
  reloadProfile,
  type ResolvedEntry
} from "@etsc/loader"
import { afterAll, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const js = (source: string) => ({ __jsExpr: source })

const patches = (input: unknown) => Effect.runSync(decodePatches(input))

const insert = (...rows: Array<unknown>) => patches([{ insert: rows }])

/** A catalog whose only plugin is `probe`. It records what a factory receives. */
const probe = () => {
  const seen = new Map<string, ResolvedEntry>()
  const catalog: ReadonlyMap<string, PluginFactory> = new Map([
    ["probe", (entry: ResolvedEntry) => {
      seen.set(entry.id, entry)
      return Plugin.mergeAll()
    }]
  ])
  return { seen, catalog }
}

const load = (layers: ReadonlyArray<ReadonlyArray<Patch>>, options: {
  readonly profileContext?: { readonly name: string; readonly dir: string }
  readonly dshHome?: string
} = {}) => {
  const { seen, catalog } = probe()
  const loaded = Effect.runPromise(Effect.scoped(
    loadProfile({ layers, catalog, ...options }).pipe(Effect.map(({ entries, unknown }) => ({ entries, unknown })))
  ))
  return loaded.then((result) => ({ ...result, seen }))
}

describe("!!js in loadProfile", () => {
  test("resolves expressions at any depth in config and keeps the raw entries", async () => {
    const { seen, entries } = await load([
      insert({
        id: "a",
        name: "probe",
        config: { list: [js("1 + 1"), { deep: js("'x'.toUpperCase()") }], plain: 3 }
      })
    ])

    expect(seen.get("a")?.config).toEqual({ list: [2, { deep: "X" }], plain: 3 })
    expect(entries[0]?.config).toEqual({ list: [js("1 + 1"), { deep: js("'x'.toUpperCase()") }], plain: 3 })
  })

  test("resolves disabled, and a static disabled still works", async () => {
    const { seen } = await load([
      insert(
        { id: "off-by-expression", name: "probe", disabled: js("1 === 1") },
        { id: "on-by-expression", name: "probe", disabled: js("1 === 2") },
        { id: "off-static", name: "probe", disabled: true },
        { id: "plain", name: "probe" }
      )
    ])

    expect([...seen.keys()]).toEqual(["on-by-expression", "plain"])
  })

  test("lets a later layer replace an expression with a plain value", async () => {
    const { seen } = await load([
      insert({ id: "a", name: "probe", disabled: js("true"), config: { v: js("1") } }),
      patches([{ id: "a", disabled: false, config: { v: 2 } }])
    ])

    expect(seen.get("a")?.config).toEqual({ v: 2 })
  })

  test("reads profileContext only when the caller supplies one", async () => {
    const row = insert({ id: "a", name: "probe", config: { name: js("ctx.get('profileContext')?.name ?? null") } })

    expect((await load([row])).seen.get("a")?.config).toEqual({ name: null })
    expect(
      (await load([row], { profileContext: { name: "fake-web", dir: "/p" } })).seen.get("a")?.config
    ).toEqual({ name: "fake-web" })
  })

  test("joins dshHomePath onto the dsh home", async () => {
    const { seen } = await load(
      [insert({ id: "a", name: "probe", config: { path: js("dshHomePath('sessions', 'x')") } })],
      { dshHome: "/h" }
    )

    expect(seen.get("a")?.config).toEqual({ path: "/h/sessions/x" })
  })

  // The DSH Loader fails only the entry whose expression throws. The rest of the profile still mounts.
  test("isolates an expression that throws to its entry, and mounts the rest", async () => {
    const { seen, catalog } = probe()
    const profile = await Effect.runPromise(Effect.scoped(loadProfile({
      layers: [insert(
        { id: "bad-config", name: "probe", config: { v: js("missing.thing") } },
        { id: "bad-disabled", name: "probe", disabled: js("(() => { throw new Error('boom') })()") },
        { id: "good", name: "probe", config: { v: 1 } }
      )],
      catalog
    })))

    expect(profile.failed.every((failure) => failure instanceof ExpressionError)).toBe(true)
    expect(profile.failed.map(({ id, field }) => [id, field])).toEqual([
      ["bad-config", "config"],
      ["bad-disabled", "disabled"]
    ])
    expect(profile.failed[0]?.message).toContain("missing")
    expect(profile.failed[1]?.message).toContain("boom")
    expect([...seen.keys()]).toEqual(["good"])
  })

  test("a group whose disabled expression throws takes its children with it, and a bad child fails alone", async () => {
    const { seen, catalog } = probe()
    const profile = await Effect.runPromise(Effect.scoped(loadProfile({
      layers: [insert(
        {
          id: "bad-group",
          name: "group",
          group: true,
          disabled: js("(() => { throw new Error('group') })()"),
          config: [{ id: "under-bad-group", name: "probe" }]
        },
        {
          id: "ok-group",
          name: "group",
          group: true,
          config: [
            { id: "bad-child", name: "probe", config: { v: js("missing.thing") } },
            { id: "good-child", name: "probe" }
          ]
        }
      )],
      catalog
    })))

    expect(profile.failed.map(({ id, field }) => [id, field])).toEqual([
      ["bad-group", "disabled"],
      ["bad-child", "config"]
    ])
    expect([...seen.keys()]).toEqual(["good-child"])
  })

  test("evaluates nothing for a disabled entry or an unknown plugin", async () => {
    const boom = { v: js("missing.thing") }
    const { seen, unknown } = await load([
      insert(
        { id: "disabled", name: "probe", disabled: true, config: boom },
        { id: "stranger", name: "not-in-catalog", config: boom }
      )
    ])

    expect(seen.size).toBe(0)
    expect(unknown).toEqual([{ _tag: "UnknownPlugin", id: "stranger", name: "not-in-catalog" }])
  })

  test("resolves Cordis config after injection, before schema validation, and rolls back a failed reload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-runtime-expression-"))
    try {
      const name = "@fixture/dynamic-config"
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          main: "./reader.ts",
          exports: { "./startup": { types: "./startup.d.ts", import: "./startup.ts", default: "./missing.js" } }
        })
      )
      writeFileSync(
        join(dir, "startup.ts"),
        `
export function apply(ctx) {
  ctx.provide("startup", { count: 3 })
}
`
      )
      writeFileSync(
        join(dir, "reader.ts"),
        `
export function Config(value) {
  if (typeof value.count !== "number") throw new Error("expected a number")
  return { count: value.count + 1 }
}
export function apply(ctx, config) {
  ctx.provide("resolvedConfig", config)
}
`
      )

      const packageDirs = new Map([[name, dir]])
      const options = (expression: string) => ({
        packageDirs,
        layers: [insert(
          { id: "reader", name, inject: ["startup"], config: { count: js(expression) } },
          { id: "startup", name: `${name}/startup` }
        )]
      })
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const loaded = yield* loadProfile(options("ctx.startup.count"))
        expect(loaded.launched.cordis.get("resolvedConfig")).toEqual({ count: 4 })
        expect(loaded.failed).toEqual([])

        const edited = yield* reloadProfile(loaded, options("ctx.startup.count * 2"))
        expect(edited.launched.cordis.get("resolvedConfig")).toEqual({ count: 7 })

        const invalid = yield* reloadProfile(edited, options("ctx.startup.missing.count"))
        expect(invalid.rolledBack).toMatchObject([{ id: "reader", restored: true }])
        expect(invalid.launched.cordis.get("resolvedConfig")).toEqual({ count: 7 })
      })))
      const invalid = await Effect.runPromise(Effect.scoped(loadProfile(options("ctx.startup.missing.count"))))
      expect(invalid.failed).toMatchObject([{ id: "reader", field: "config" }])
      expect([...invalid.mounts.keys()]).toEqual(["startup"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("!!js in a patch file", () => {
  const dir = mkdtempSync(join(tmpdir(), "etsc-host-expression-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const read = (text: string) => {
    const path = join(dir, `${Math.random().toString(36).slice(2)}.yml`)
    writeFileSync(path, text)
    return Effect.runPromise(readPatchFile(path).pipe(Effect.provide(layer)))
  }

  test("keeps the source text instead of running it", async () => {
    const [patch] = await read([
      "- insert:",
      "    - id: a",
      "      name: probe",
      "      disabled: !!js process.platform === 'win32'",
      "      config:",
      "        root: !!js dshHomePath('x')",
      ""
    ].join("\n"))

    expect(patch).toMatchObject({
      _tag: "insert",
      insert: [{
        id: "a",
        disabled: js("process.platform === 'win32'"),
        config: { root: js("dshHomePath('x')") }
      }]
    })
  })

  test("rejects an unknown tag", async () => {
    const error = await read("- insert:\n    - id: a\n      name: probe\n      config: !!nope x\n").catch((e) => e)
    expect(error).toBeInstanceOf(PatchFileError)
    expect(error.message).toContain("nope")
  })

  test("rejects an expression in a field that is not config or disabled", async () => {
    const error = await read("- insert:\n    - id: a\n      name: !!js \"'probe'\"\n").catch((e) => e)
    expect(error).toBeInstanceOf(PatchFileError)
  })
})
