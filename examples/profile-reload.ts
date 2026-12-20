import { layer, type LoadedProfile, loadProfile, readTomlProfile, reloadProfile } from "@etsc/loader"
import { Console, Effect, FileSystem, Option } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { awaitStatus } from "./AwaitStatus.ts"
import { profileCatalog, Storage, StorageJson, Timer } from "./profile-plugins.ts"

const activeEntryId = Effect.fn("activeEntryId")(function*(loaded: LoadedProfile, name: string) {
  const entry = (yield* loaded.launched.root.children).find((child) => child.name === name)
  assert.ok(entry)
  for (const child of yield* entry.children) yield* awaitStatus(child, "Active")
  return entry.id
})

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped()
  const catalog = profileCatalog()
  const read = Effect.fn("read")(function*(root: string | number) {
    yield* fs.writeFileString(
      join(dir, "profile.toml"),
      `bundles = ["profile-base"]

[[overrides]]
id = "storage"
config = { root = ${JSON.stringify(root)} }
`
    )
    const profile = yield* readTomlProfile({
      dir,
      resolveBundle: (name) => join(import.meta.dir, "profile", "bundles", name)
    })
    return { ...profile, catalog }
  })

  const first = yield* loadProfile(yield* read("second"))
  const registry = first.launched.registry
  const timer = yield* registry.get(Timer)
  const writer = yield* registry.get(StorageJson)
  const storageId = yield* activeEntryId(first, "storage")
  const writerId = yield* activeEntryId(first, "storage-json")
  yield* Console.log("Initial:", yield* writer.write("note", "hello"))

  const next = yield* reloadProfile(first, yield* read("third"))
  assert.deepEqual(next.rolledBack, [])
  assert.equal(next.launched.registry, registry)
  assert.equal(yield* registry.get(Timer), timer)
  assert.notEqual(yield* activeEntryId(next, "storage"), storageId)
  assert.equal(yield* activeEntryId(next, "storage-json"), writerId)
  const updated = yield* registry.get(StorageJson)
  assert.notEqual(updated, writer)
  const result = yield* updated.write("note", "world")
  assert.equal(result, "third:json:note")
  yield* Console.log("Reload:", result, "| same writer entry, new service")

  const failed = yield* reloadProfile(next, yield* read(42))
  assert.deepEqual(failed.rolledBack.map(({ id, restored }) => [id, restored]), [["storage", true]])
  const restored = yield* registry.get(Storage)
  assert.equal(restored.root, "third")
  assert.ok(Option.isNone(yield* restored.get("note")))
  yield* Console.log("Restored:", restored.root, "| note missing")
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)))
