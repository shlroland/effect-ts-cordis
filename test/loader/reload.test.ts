import { type Instance, Registry } from "@etsc/core"
import { decodePatches, type LoadedProfile, loadProfile, reloadProfile, watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Option, Ref } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { profileCatalog, Storage, storageLive, Timer } from "../../examples/profile-plugins.ts"
import { eventually } from "./fixtures/eventually.ts"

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
  test("keeps scoped host plugins when a profile entry is removed", async () => {
    const service = { ready: true }
    let disposed = false
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers: [layers("first")],
        catalog: profileCatalog(),
        prepareHost: (ctx) =>
          Effect.promise(() =>
            ctx.plugin((host) => {
              host.provide("hostService", service)
              host.effect(() => () => {
                disposed = true
              })
            }).await()
          ).pipe(Effect.asVoid)
      })
      expect(loaded.launched.cordis.get("hostService")).toBe(service)
      const next = yield* reloadProfile(loaded, { layers: [layers("second", false)], catalog: profileCatalog() })
      expect(next.launched.cordis.get("hostService")).toBe(service)
      expect(disposed).toBe(false)
      expect(yield* Effect.flip(next.launched.registry.get(Timer))).toBeInstanceOf(Registry.ServiceNotFound)
    })))
    expect(disposed).toBe(true)
  })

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

  // The DSH Loader reads `disabled` on every tree update, so a row flips when a reload sees a different answer.
  test("mounts and unmounts an entry whose disabled expression changes between reloads", async () => {
    const patches = Effect.runSync(decodePatches([{
      insert: [
        { id: "storage", name: "storage", config: { root: "first" } },
        { id: "timer", name: "timer", disabled: { __jsExpr: "ctx.get('profileContext')?.name === 'desktop'" } }
      ]
    }]))
    const options = (name: string) => ({
      layers: [patches],
      catalog: profileCatalog(),
      profileContext: { name, dir: "/profile" }
    })
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile(options("web"))
      expect((yield* loaded.launched.registry.get(Timer)).ready).toBe(true)
      const storage = yield* childId(loaded.launched.root, "storage")

      const desktop = yield* reloadProfile(loaded, options("desktop"))
      expect(yield* Effect.flip(desktop.launched.registry.get(Timer))).toBeInstanceOf(Registry.ServiceNotFound)
      expect(yield* childId(desktop.launched.root, "storage")).toBe(storage)

      const web = yield* reloadProfile(desktop, options("web"))
      expect((yield* web.launched.registry.get(Timer)).ready).toBe(true)
      expect(yield* childId(web.launched.root, "storage")).toBe(storage)
    })))
  })

  test("unmounts the children of a group once it is disabled, and mounts them when it is enabled again", async () => {
    const base = Effect.runSync(decodePatches([{
      insert: [{ id: "room", name: "room", group: true, config: [{ id: "timer", name: "timer" }] }]
    }]))
    const off = Effect.runSync(decodePatches([{ id: "room", disabled: true }]))
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({ layers: [base], catalog: profileCatalog() })
      expect((yield* loaded.launched.registry.get(Timer)).ready).toBe(true)

      const disabled = yield* reloadProfile(loaded, { layers: [base, off], catalog: profileCatalog() })
      expect(yield* Effect.flip(disabled.launched.registry.get(Timer))).toBeInstanceOf(Registry.ServiceNotFound)

      const enabled = yield* reloadProfile(disabled, { layers: [base], catalog: profileCatalog() })
      expect((yield* enabled.launched.registry.get(Timer)).ready).toBe(true)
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

/**
 * The running Storage root, or `undefined` while a reload has it unmounted. A reload unmounts a changed service before it
 * mounts the new one, so a read in that window must not fail the poll.
 */
const rootIfMounted = (current: Ref.Ref<LoadedProfile>) =>
  Effect.gen(function*() {
    const loaded = yield* Ref.get(current)
    const found = yield* Effect.option(loaded.launched.registry.get(Storage))
    return Option.isSome(found) ? found.value.root : undefined
  })

describe("watchProfile", () => {
  test.each(["startup", "reload"])("applies a config write made during %s", async (phase) => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-watch-mount-"))
    const write = (root: string) =>
      writeFileSync(join(dir, "cordis.yml"), `- id: storage\n  name: storage\n  config:\n    root: ${root}\n`)
    try {
      writeFileSync(join(dir, "package.json"), "{}")
      write("first")
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        let armed = phase === "startup"
        const current = yield* watchProfile({
          dir,
          catalog: new Map([["storage", (entry) => {
            if (armed) {
              armed = false
              write("second")
            }
            return storageLive(entry.config)
          }]])
        })
        if (phase === "reload") {
          armed = true
          write("intermediate")
        }
        expect(yield* eventually(rootIfMounted(current), (value) => value === "second")).toBe("second")
      })))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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
        return yield* eventually(rootIfMounted(current), (value) => value === "second")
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
        return yield* eventually(rootIfMounted(current), (value) => value === "second")
      })))
      expect(root).toBe("second")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("keeps watching the final bundle when the list changes during resolution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-switch-"))
    const select = (bundles: Array<string>) =>
      writeFileSync(join(dir, "package.json"), JSON.stringify({ dsh: { profile: { bundles } } }))
    const write = (bundle: string, root: string) =>
      writeFileSync(join(dir, bundle, "patch.yml"), `- id: storage\n  config:\n    root: ${root}\n`)
    try {
      select([])
      writeFileSync(join(dir, "cordis.yml"), "- id: storage\n  name: storage\n  config:\n    root: base\n")
      for (const bundle of ["one", "two"]) {
        mkdirSync(join(dir, bundle))
        writeFileSync(join(dir, bundle, "package.json"), JSON.stringify({ dsh: { bundle: { patch: "patch.yml" } } }))
        write(bundle, bundle)
      }
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const current = yield* watchProfile({
          dir,
          catalog: profileCatalog(),
          resolveBundle: (name) => {
            if (name === "one") select(["two"])
            return join(dir, name)
          }
        })
        select(["one"])
        expect(yield* eventually(rootIfMounted(current), (root) => root === "two")).toBe("two")
        write("two", "updated")
        expect(yield* eventually(rootIfMounted(current), (root) => root === "updated")).toBe("updated")
      })))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("rereads every bundle patch, including a patch added with the bundle list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "etsc-loader-watch-bundle-"))
    const one = join(dir, "bundles", "one")
    const two = join(dir, "bundles", "two")
    mkdirSync(one, { recursive: true })
    mkdirSync(two, { recursive: true })
    const bundlePackage = (patch: string | ReadonlyArray<string>) =>
      JSON.stringify({ name: "bundle", dsh: { bundle: { patch } } })
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "hot", dsh: { profile: { bundles: ["one"] } } })
    )
    writeFileSync(join(one, "package.json"), bundlePackage(["./a.yml", "./b.yml"]))
    writeFileSync(
      join(one, "a.yml"),
      "- insert:\n    - id: storage\n      name: storage\n      config:\n        root: from-a\n"
    )
    writeFileSync(
      join(one, "b.yml"),
      "- id: storage\n  config:\n    root: from-b\n"
    )
    writeFileSync(join(two, "package.json"), bundlePackage("./cordis.patch.yml"))
    writeFileSync(
      join(two, "cordis.patch.yml"),
      "- id: storage\n  config:\n    root: from-two\n"
    )
    const resolveBundle = (packageName: string) => join(dir, "bundles", packageName)
    try {
      const root = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const current = yield* watchProfile({
          dir,
          layers: [],
          catalog: profileCatalog(),
          resolveBundle
        })
        const storage = () => rootIfMounted(current)
        expect(yield* storage()).toBe("from-b")
        writeFileSync(
          join(one, "b.yml"),
          "- id: storage\n  config:\n    root: second\n"
        )
        expect(yield* eventually(storage(), (value) => value === "second")).toBe("second")
        writeFileSync(
          join(dir, "package.json"),
          JSON.stringify({ name: "hot", dsh: { profile: { bundles: ["one", "two"] } } })
        )
        expect(yield* eventually(storage(), (value) => value === "from-two")).toBe("from-two")
        writeFileSync(
          join(two, "cordis.patch.yml"),
          "- id: storage\n  config:\n    root: third\n"
        )
        return yield* eventually(storage(), (value) => value === "third")
      })))
      expect(root).toBe("third")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
