import { type Instance, Registry } from "@etsc/core"
import { decodePatches, loadProfile, reloadProfile, watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Ref } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { profileCatalog, Storage, Timer } from "../../examples/profile-plugins.ts"

const layers = (root: string, timer = true) =>
  Effect.runSync(decodePatches([{
    insert: [
      { id: "storage", name: "storage", config: { root } },
      ...(timer ? [{ id: "timer", name: "timer" }] : [])
    ]
  }]))

const childId = (root: Instance.Instance, name: string) =>
  Effect.gen(function*() {
    const children = yield* root.children
    return children.find((child) => child.name === name)?.id
  })

describe("reloadProfile", () => {
  test("keeps an unchanged entry and remounts one whose config changed", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers: [layers("first")],
        catalog: profileCatalog()
      })
      const timer = yield* childId(loaded.launched.root, "timer")
      const storage = yield* childId(loaded.launched.root, "storage")
      const next = yield* reloadProfile(loaded, {
        layers: [layers("second")],
        catalog: profileCatalog()
      })
      expect(yield* childId(next.launched.root, "timer")).toBe(timer)
      expect(yield* childId(next.launched.root, "storage")).not.toBe(storage)
      expect((yield* next.launched.registry.get(Storage)).root).toBe("second")
      expect((yield* next.launched.registry.get(Timer)).ready).toBe(true)
    })))
  })

  test("unloads an entry the new patch removed", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers: [layers("first")],
        catalog: profileCatalog()
      })
      const next = yield* reloadProfile(loaded, {
        layers: [layers("first", false)],
        catalog: profileCatalog()
      })
      const missing = yield* Effect.flip(next.launched.registry.get(Timer))
      expect(missing).toBeInstanceOf(Registry.ServiceNotFound)
      expect((yield* next.launched.registry.get(Storage)).root).toBe("first")
    })))
  })
})

describe("watchProfile", () => {
  test("rereads cordis.patch.yml and updates the running service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-watch-"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hot" }))
    writeFileSync(
      join(dir, "cordis.patch.yml"),
      "- insert:\n    - id: storage\n      name: storage\n      config:\n        root: first\n"
    )
    try {
      const root = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const current = yield* watchProfile({
          dir,
          layers: [],
          catalog: profileCatalog()
        })
        expect((yield* (yield* Ref.get(current)).launched.registry.get(Storage)).root).toBe("first")
        writeFileSync(
          join(dir, "cordis.patch.yml"),
          "- insert:\n    - id: storage\n      name: storage\n      config:\n        root: second\n"
        )
        yield* Effect.sleep("1 second")
        return (yield* (yield* Ref.get(current)).launched.registry.get(Storage)).root
      })))
      expect(root).toBe("second")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rereads cordis.yml and updates the running service", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-watch-base-"))
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hot" }))
    writeFileSync(
      join(dir, "cordis.yml"),
      "- id: storage\n  name: storage\n  config:\n    root: first\n"
    )
    try {
      const root = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const current = yield* watchProfile({
          dir,
          layers: [],
          catalog: profileCatalog()
        })
        expect((yield* (yield* Ref.get(current)).launched.registry.get(Storage)).root).toBe("first")
        writeFileSync(
          join(dir, "cordis.yml"),
          "- id: storage\n  name: storage\n  config:\n    root: second\n"
        )
        yield* Effect.sleep("1 second")
        return (yield* (yield* Ref.get(current)).launched.registry.get(Storage)).root
      })))
      expect(root).toBe("second")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
