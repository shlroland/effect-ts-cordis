import { Plugin } from "@etsc/core"
import { layer, loadProfile, readTomlProfile, resolvePackageDirs, watchProfile } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Effect, Option, Ref } from "effect"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eventually } from "./fixtures/eventually.ts"

const Room = Plugin.service("room")<{ readonly id: string }>()
const pluginRow = "[[plugins]]\nid = \"desk\"\nname = \"room-plugin\"\n"

test("loads installed packages from TOML bundles and applies profile overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsc-toml-profile-"))
  try {
    const installAnchor = join(dir, "package.json")
    const modules = join(dir, "node_modules")
    const bundle = join(modules, "rooms")
    mkdirSync(bundle, { recursive: true })
    symlinkSync(join(import.meta.dir, "fixtures/room-plugin"), join(modules, "room-plugin"), "dir")
    writeFileSync(installAnchor, JSON.stringify({ dependencies: { rooms: "1.0.0" } }))
    writeFileSync(join(bundle, "package.json"), JSON.stringify({ dependencies: { "room-plugin": "1.0.0" } }))
    writeFileSync(join(bundle, "bundle.toml"), `${pluginRow}disabled = true\n`)
    writeFileSync(join(dir, "profile.toml"), "bundles = [\"rooms\"]\n[[overrides]]\nid = \"desk\"\ndisabled = false\n")
    writeFileSync(join(dir, "cordis.patch.yml"), "- id: desk\n  disabled: true\n")

    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const profile = yield* readTomlProfile({ dir })
        const packageDirs = yield* resolvePackageDirs({ profileDir: dir, installAnchor })
        const loaded = yield* loadProfile({ ...profile, packageDirs })
        expect(loaded.unknown).toEqual([])
        expect((yield* loaded.launched.registry.get(Room)).id).toBe("desk")
      })).pipe(Effect.provide(layer))
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("reloads a TOML profile when its bundle changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsc-toml-watch-"))
  try {
    const file = join(dir, "bundle.toml")
    writeFileSync(join(dir, "profile.toml"), "bundles = [\"rooms\"]\n")
    writeFileSync(file, pluginRow)
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const current = yield* watchProfile({
        dir,
        format: "toml",
        resolveBundle: () => dir,
        packageDirs: new Map([["room-plugin", join(import.meta.dir, "fixtures/room-plugin")]])
      })
      const room = Ref.get(current).pipe(
        Effect.flatMap((loaded) => Effect.option(loaded.launched.registry.get(Room)))
      )
      expect(Option.isSome(yield* room)).toBe(true)
      writeFileSync(file, `${pluginRow}disabled = true\n`)
      yield* eventually(room, Option.isNone)
      writeFileSync(file, pluginRow)
      expect(Option.getOrThrow(yield* eventually(room, Option.isSome)).id).toBe("desk")
    })))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("rejects malformed profiles, duplicate IDs, unknown overrides and embedded expressions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "etsc-toml-invalid-"))
  const path = join(dir, "profile.toml")
  try {
    const read = readTomlProfile({ dir }).pipe(Effect.flip, Effect.provide(layer))
    for (
      const [content, diagnostic] of [
        ["bundles = [", /TOML/],
        ["bundle = []", /excess property.*\n.*bundle/],
        [pluginRow.repeat(2), /duplicate plugin id/],
        ["[[overrides]]\nid = \"missing\"\ndisabled = true\n", /unknown plugin id/],
        [`${pluginRow}config = { nested = [{ __jsExpr = "true" }] }\n`, /reserved for Cordis YAML/]
      ] as const
    ) {
      writeFileSync(path, content)
      const error = await Effect.runPromise(read)
      expect(error.path).toBe(path)
      expect(error.message).toMatch(diagnostic)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
