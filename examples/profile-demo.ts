import { layer, loadProfile, readProfileLayers, readTomlProfile } from "@etsc/loader"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { profileCatalog, Storage, StorageJson, Timer } from "./profile-plugins.ts"

const dir = join(import.meta.dir, "profile")
const readProfile = process.argv.includes("--toml") ? readTomlProfile : readProfileLayers

const demo = Effect.gen(function*() {
  const profile = yield* readProfile({
    dir,
    resolveBundle: (packageName) => join(dir, "bundles", packageName)
  })
  assert.deepEqual(profile.skipped, [])
  const loaded = yield* loadProfile({
    name: "profile-demo",
    base: profile.base,
    layers: profile.layers,
    catalog: profileCatalog()
  })
  assert.deepEqual(loaded.warnings, [])
  assert.deepEqual(loaded.unknown, [])

  const timer = yield* loaded.launched.registry.get(Timer)
  const storage = yield* loaded.launched.registry.get(Storage)
  const json = yield* loaded.launched.registry.get(StorageJson)
  const written = yield* json.write("note", "hello")
  assert.equal(timer.ready, true)
  assert.equal(storage.root, "second")
  assert.equal(written, "second:json:note")
  yield* Effect.log(`timer ready, storage root ${storage.root}, write ${written}`)
})

await Effect.runPromise(Effect.scoped(demo).pipe(Effect.provide(layer)))
