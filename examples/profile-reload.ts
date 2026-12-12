import { decodePatches, layer, loadProfile, readTomlProfile, reloadProfile } from "@etsc/loader"
import { Console, Effect } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { profileCatalog, Storage, Timer } from "./profile-plugins.ts"

const program = Effect.scoped(Effect.gen(function*() {
  const dir = join(import.meta.dir, "profile")
  const profile = yield* readTomlProfile({
    dir,
    resolveBundle: (name) => join(dir, "bundles", name)
  })
  const options = { name: "reload-demo", base: profile.base, layers: profile.layers, catalog: profileCatalog() }
  const loaded = yield* loadProfile(options)
  const first = yield* loaded.launched.registry.get(Storage)
  const timer = yield* loaded.launched.registry.get(Timer)
  yield* first.put("note", "hello")
  yield* Console.log(`Before: ${first.root}`)

  const patch = yield* decodePatches([{ id: "storage", config: { root: "third" } }])
  const next = yield* reloadProfile(loaded, { ...options, layers: [...profile.layers, patch] })
  const replacement = yield* next.launched.registry.get(Storage)
  assert.equal(replacement.root, "third")
  assert.notEqual(replacement, first)
  assert.equal(yield* next.launched.registry.get(Timer), timer)
  assert.equal((yield* replacement.get("note"))._tag, "None")
  assert.deepEqual(next.rolledBack, [])
  yield* Console.log(`After: ${replacement.root}`)
  yield* Console.log("Timer retained; storage recreated; in-memory note cleared.")
})).pipe(Effect.provide(layer))

await Effect.runPromise(program)
