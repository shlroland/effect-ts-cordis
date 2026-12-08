import { layer, loadProfile, readProfileLayers } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { profileCatalog, Storage, Timer } from "../../examples/profile-plugins.ts"

const profileDir = join(import.meta.dir, "../../examples/profile")

const resolveBundle = (packageName: string) => join(profileDir, "bundles", packageName)

describe("readProfileLayers", () => {
  test("reads dsh.profile.bundles and applies the profile patch last", async () => {
    const profile = await Effect.runPromise(
      readProfileLayers({
        dir: profileDir,
        resolveBundle
      }).pipe(Effect.provide(layer))
    )

    expect(profile.skipped).toEqual([])
    expect(profile.base).toEqual([])
    expect(profile.layers).toHaveLength(2)
    expect(profile.layers[0]?.[0]?._tag).toBe("insert")
    expect(profile.layers[1]?.[0]).toMatchObject({ _tag: "override", id: "storage" })

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers: profile.layers,
        catalog: profileCatalog()
      })
      expect((yield* loaded.launched.registry.get(Storage)).root).toBe("second")
    })))
  })

  test("skips a bundle the resolver cannot find", async () => {
    const profile = await Effect.runPromise(
      readProfileLayers({
        dir: profileDir,
        resolveBundle: () => undefined
      }).pipe(Effect.provide(layer))
    )

    expect(profile.skipped).toEqual([{
      _tag: "SkippedBundle",
      packageName: "profile-base",
      reason: "cannot resolve profile-base"
    }])
    expect(profile.base).toEqual([])
    expect(profile.layers).toHaveLength(1)
  })

  test("reads cordis.yml first, then bundle patches, then the profile patch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-base-"))
    const bundle = join(dir, "bundles", "desk")
    mkdirSync(bundle, { recursive: true })
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "desk", dsh: { profile: { bundles: ["desk"] } } })
    )
    writeFileSync(
      join(dir, "cordis.yml"),
      "- id: timer\n  name: timer\n- id: storage\n  name: storage\n  config:\n    root: base\n"
    )
    writeFileSync(
      join(bundle, "package.json"),
      JSON.stringify({ name: "desk", dsh: { bundle: { patch: "./cordis.patch.yml" } } })
    )
    writeFileSync(
      join(bundle, "cordis.patch.yml"),
      "- id: storage\n  config:\n    root: bundle\n"
    )
    writeFileSync(
      join(dir, "cordis.patch.yml"),
      "- id: storage\n  config:\n    root: profile\n"
    )
    try {
      const profile = await Effect.runPromise(
        readProfileLayers({
          dir,
          resolveBundle: () => bundle
        }).pipe(Effect.provide(layer))
      )
      expect(profile.base.map((entry) => entry.id)).toEqual(["timer", "storage"])
      expect(profile.base[1]?.config).toEqual({ root: "base" })
      expect(profile.layers).toHaveLength(2)
      expect(profile.watched).toEqual([
        join(dir, "package.json"),
        join(dir, "cordis.yml"),
        join(bundle, "cordis.patch.yml"),
        join(dir, "cordis.patch.yml")
      ])

      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const loaded = yield* loadProfile({
          base: profile.base,
          layers: profile.layers,
          catalog: profileCatalog()
        })
        expect((yield* loaded.launched.registry.get(Timer)).ready).toBe(true)
        expect((yield* loaded.launched.registry.get(Storage)).root).toBe("profile")
      })))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rejects a cordis.yml that is not an entry list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-base-bad-"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "desk" }))
    writeFileSync(join(dir, "cordis.yml"), "name: storage\n")
    try {
      const error = await Effect.runPromise(
        readProfileLayers({ dir }).pipe(Effect.flip, Effect.provide(layer))
      )
      expect(error._tag).toBe("PatchFileError")
      expect(error.message).toBe("config file must be a list of entries")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("applies the home patch and explicit overlays after the profile patch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-overlays-"))
    const home = join(dir, "home")
    const first = join(dir, "first.yml")
    const second = join(dir, "second.yml")
    try {
      mkdirSync(home)
      writeFileSync(join(dir, "package.json"), "{}")
      writeFileSync(join(dir, "cordis.yml"), "- id: storage\n  name: storage\n")
      const writePatch = (path: string, root: string) =>
        writeFileSync(path, `- id: storage\n  config: { root: ${root} }\n`)
      writePatch(join(dir, "cordis.patch.yml"), "profile")
      writePatch(join(home, "cordis.patch.yml"), "home")
      writePatch(first, "first")
      writePatch(second, "second")

      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const read = (overlayPaths: ReadonlyArray<string>) =>
          readProfileLayers({ dir, home, overlayPaths }).pipe(Effect.provide(layer))
        const homeProfile = yield* read([])
        const homeApp = yield* loadProfile({ ...homeProfile, catalog: profileCatalog() })
        expect((yield* homeApp.launched.registry.get(Storage)).root).toBe("home")

        const patched = yield* read([first, second])
        const patchedApp = yield* loadProfile({ ...patched, catalog: profileCatalog() })
        expect((yield* patchedApp.launched.registry.get(Storage)).root).toBe("second")
        expect(patched.watched.slice(-3)).toEqual([join(home, "cordis.patch.yml"), first, second])

        const missing = join(dir, "missing.yml")
        expect(yield* read([missing]).pipe(Effect.flip)).toMatchObject({ _tag: "PatchFileError", path: missing })
      })))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
