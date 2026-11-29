import { layer, loadProfile, readProfileLayers } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { profileCatalog, Storage } from "../../examples/profile-plugins.ts"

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
    expect(profile.layers).toHaveLength(1)
  })
})
