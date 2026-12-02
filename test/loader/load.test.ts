import { Registry } from "@etsc/core"
import { decodePatches, loadProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { profileCatalog, Storage, StorageJson, Timer } from "../../examples/profile-plugins.ts"

const patches = (input: unknown) => Effect.runSync(decodePatches(input))

const base = () =>
  patches([
    {
      insert: [
        { id: "storage-json", name: "storage-json", config: { backend: "json" } },
        { id: "timer", name: "timer" },
        { id: "storage", name: "storage", config: { root: "first" } }
      ]
    }
  ])

describe("loadProfile", () => {
  test("mounts timer and storage after a cordis patch replaces the storage root", async () => {
    const user = patches([
      { id: "storage", config: { root: "second" } }
    ])
    const written = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        name: "profile",
        layers: [base(), user],
        catalog: profileCatalog()
      })
      const timer = yield* loaded.launched.registry.get(Timer)
      const storage = yield* loaded.launched.registry.get(Storage)
      const json = yield* loaded.launched.registry.get(StorageJson)
      expect(timer.ready).toBe(true)
      expect(storage.root).toBe("second")
      expect(yield* json.write("note", "hello")).toBe("second:json:note")
      expect(Option.isSome(yield* storage.get("note"))).toBe(true)
      return storage
    })))

    expect(Option.isNone(await Effect.runPromise(written.get("note")))).toBe(true)
  })

  test("holds a graph plugin whose entry injects a missing service instead of failing the load", async () => {
    const user = patches([
      { id: "timer", disabled: true },
      { insert: [{ id: "held-timer", name: "timer", inject: ["nowhere"] }] }
    ])
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      // Would fail with LaunchTimeout after 5 seconds if a waiting plugin counted as a failed activation.
      const loaded = yield* loadProfile({
        layers: [base(), user],
        catalog: profileCatalog()
      })
      expect(loaded.unknown).toEqual([])
      const held = yield* Effect.flip(loaded.launched.registry.get(Timer))
      expect(held).toBeInstanceOf(Registry.ServiceNotFound)
      expect((yield* loaded.launched.registry.get(Storage)).root).toBe("first")
    })))
  })

  test("does not mount a disabled timer and reports an unknown name", async () => {
    const user = patches([
      { id: "timer", disabled: true },
      { insert: [{ id: "extra", name: "missing-plugin" }] }
    ])
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers: [base(), user],
        catalog: profileCatalog()
      })
      expect(loaded.unknown).toEqual([{ _tag: "UnknownPlugin", id: "extra", name: "missing-plugin" }])
      const missing = yield* Effect.flip(loaded.launched.registry.get(Timer))
      expect(missing).toBeInstanceOf(Registry.ServiceNotFound)
      expect((yield* loaded.launched.registry.get(Storage)).root).toBe("first")
    })))
  })
})
