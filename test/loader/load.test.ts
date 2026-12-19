import { type Cordis, Plugin, Registry } from "@etsc/core"
import { decodePatches, loadProfile, PluginActivationTimeout } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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
  test("the host can scope a plugin activation deadline to one load", async () => {
    const pending = Plugin.gen(function*() {
      yield* Effect.never
    })
    const error = await Effect.runPromise(Effect.scoped(
      loadProfile({
        base: [{ id: "pending", name: "pending" }],
        layers: [],
        catalog: new Map([["pending", () => pending]])
      }).pipe(Effect.provideService(PluginActivationTimeout, "20 millis"), Effect.flip)
    ))
    expect(error).toMatchObject({ _tag: "LaunchTimeout", within: "20 millis" })
    expect(Effect.runSync(PluginActivationTimeout)).toBe("5 seconds")
  })

  test("a Cordis component can dispose the whole profile from its root context", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".root-context-"))
    try {
      writeFileSync(
        join(dir, "index.ts"),
        `import { Cordis } from "@etsc/core"
export function apply(ctx) { ctx.provide("probeRoot", ctx[Cordis.Context.root].fiber) }`
      )
      const probeRoot = Plugin.service("probeRoot")<Cordis.Context["fiber"]>()
      const disposed: Array<string> = []
      const sibling = Plugin.gen(function*() {
        yield* Effect.addFinalizer(() => Effect.sync(() => disposed.push("sibling")))
      })
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* loadProfile({
          base: [{ id: "probe", name: "probe" }, { id: "sibling", name: "sibling" }],
          layers: [],
          packageDirs: new Map([["probe", dir]]),
          catalog: new Map([["sibling", () => sibling]])
        })
        const root = yield* launched.registry.get(probeRoot)
        expect(root.id).toBe(launched.root.id)
        yield* Effect.promise(() => root.dispose())
        expect(disposed).toEqual(["sibling"])
      })))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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
