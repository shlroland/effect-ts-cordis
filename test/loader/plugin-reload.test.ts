import { Registry } from "@etsc/core"
import { decodePatches, loadProfile, reloadProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import {
  dependencySource,
  dshClassSource,
  dshFailingSource,
  dshNamedClassSource,
  dshObjectSource,
  dshSource,
  failsToActivate,
  failsToImport,
  type HotPackage,
  HotRoom,
  makeHotPackage,
  readsDependency,
  readsOutside,
  versioned
} from "./fixtures/hot-plugin.ts"

const optionsFor = (pkg: HotPackage) => ({
  layers: [Effect.runSync(decodePatches([{ insert: [{ id: "desk", name: "hot-room" }] }]))],
  packageDirs: new Map([["hot-room", pkg.dir]])
})

const run = async <A>(initial: string, body: (pkg: HotPackage) => Effect.Effect<A, unknown, any>) => {
  const pkg = makeHotPackage(initial)
  try {
    return await Effect.runPromise(Effect.scoped(body(pkg)) as Effect.Effect<A>)
  } finally {
    pkg.remove()
  }
}

describe("reloadProfile with a changed plugin package", () => {
  test("remounts a plugin whose source changed, with the new code", async () => {
    const versions = await run(versioned("v1"), (pkg) =>
      Effect.gen(function*() {
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        const first = (yield* loaded.launched.registry.get(HotRoom)).version
        pkg.write(versioned("v2"))
        const next = yield* reloadProfile(loaded, options, [pkg.entry])
        return [first, (yield* next.launched.registry.get(HotRoom)).version]
      }))
    expect(versions).toEqual(["v1", "v2"])
  })

  test("reloads a plugin when a file it imports changed", async () => {
    const versions = await run(readsDependency(), (pkg) =>
      Effect.gen(function*() {
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        const first = (yield* loaded.launched.registry.get(HotRoom)).version
        pkg.writeDependency(dependencySource("d2"))
        const next = yield* reloadProfile(loaded, options, [pkg.dependency])
        return [first, (yield* next.launched.registry.get(HotRoom)).version]
      }))
    expect(versions).toEqual(["d1", "d2"])
  })

  test("restores the previous plugin when its replacement fails to activate", async () => {
    const result = await run(versioned("v1"), (pkg) =>
      Effect.gen(function*() {
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        pkg.write(failsToActivate())
        const rolledBack = yield* reloadProfile(loaded, options, [pkg.entry])
        const restored = (yield* rolledBack.launched.registry.get(HotRoom)).version
        pkg.write(versioned("v3"))
        const recovered = yield* reloadProfile(rolledBack, options, [pkg.entry])
        return {
          restored,
          failures: rolledBack.rolledBack.map(({ id, name, restored, message }) => ({
            id,
            name,
            restored,
            message
          })),
          recovered: (yield* recovered.launched.registry.get(HotRoom)).version,
          failuresAfterRecovery: recovered.rolledBack.length
        }
      }))
    expect(result).toEqual({
      restored: "v1",
      // The plugin's own error, not a generic "ended Failed" line.
      failures: [{ id: "desk", name: "hot-room", restored: true, message: "activation failed" }],
      recovered: "v3",
      failuresAfterRecovery: 0
    })
  })

  test("stops the previous plugin when its replacement cannot be imported, and recovers on the next fix", async () => {
    const result = await run(versioned("v1"), (pkg) =>
      Effect.gen(function*() {
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        pkg.write(failsToImport())
        const stopped = yield* reloadProfile(loaded, options, [pkg.entry])
        const missing = yield* Effect.flip(stopped.launched.registry.get(HotRoom))
        pkg.write(versioned("v3"))
        const recovered = yield* reloadProfile(stopped, options, [pkg.entry])
        return {
          stopped: missing instanceof Registry.ServiceNotFound,
          failures: stopped.rolledBack.map(({ id, restored }) => ({ id, restored })),
          recovered: (yield* recovered.launched.registry.get(HotRoom)).version
        }
      }))
    expect(result).toEqual({
      stopped: true,
      failures: [{ id: "desk", restored: false }],
      recovered: "v3"
    })
  })

  test("reloads a plugin when a file it imports outside its package changed", async () => {
    const versions = await run(versioned("v1"), (pkg) =>
      Effect.gen(function*() {
        const sharedDir = mkdtempSync(join(import.meta.dir, ".hot-shared-"))
        const shared = join(sharedDir, "dep.ts")
        writeFileSync(shared, dependencySource("out-1"))
        const spec = relative(pkg.dir, shared).split(sep).join("/")
        pkg.write(readsOutside(spec))
        try {
          const options = optionsFor(pkg)
          const loaded = yield* loadProfile(options)
          const first = (yield* loaded.launched.registry.get(HotRoom)).version
          writeFileSync(shared, dependencySource("out-2"))
          const next = yield* reloadProfile(loaded, options, [shared])
          return [first, (yield* next.launched.registry.get(HotRoom)).version]
        } finally {
          rmSync(sharedDir, { recursive: true, force: true })
        }
      }))
    expect(versions).toEqual(["out-1", "out-2"])
  })

  test("mounts a DSH apply component, and runs its disposer when it is replaced", async () => {
    const result = await run(dshSource("v1"), (pkg) =>
      Effect.gen(function*() {
        const log: Array<string> = []
        Object.assign(globalThis, { __dshLog: log })
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        const names = (yield* loaded.launched.root.children).map((child) => child.name)
        pkg.write(dshSource("v2"))
        yield* reloadProfile(loaded, options, [pkg.entry])
        return { names, log: [...log] }
      }))
    expect(result).toEqual({ names: ["desk"], log: ["start:v1", "stop:v1", "start:v2"] })
  })

  test("restores a DSH apply component when its replacement fails to activate", async () => {
    const result = await run(dshSource("v1"), (pkg) =>
      Effect.gen(function*() {
        const log: Array<string> = []
        Object.assign(globalThis, { __dshLog: log })
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        pkg.write(dshFailingSource)
        const reloaded = yield* reloadProfile(loaded, options, [pkg.entry])
        return {
          log: [...log],
          rolledBack: reloaded.rolledBack.map(({ id, message, restored }) => ({ id, message, restored }))
        }
      }))
    expect(result).toEqual({
      log: ["start:v1", "stop:v1", "start:bad", "start:v1"],
      rolledBack: [{ id: "desk", message: "activation failed", restored: true }]
    })
  })

  test("mounts a default class and an { apply } object, and reloads each one", async () => {
    const mount = (initial: string, next: string) =>
      run(initial, (pkg) =>
        Effect.gen(function*() {
          const log: Array<string> = []
          Object.assign(globalThis, { __dshLog: log })
          const options = optionsFor(pkg)
          const loaded = yield* loadProfile(options)
          pkg.write(next)
          yield* reloadProfile(loaded, options, [pkg.entry])
          return [...log]
        }))
    expect(await mount(dshClassSource("v1"), dshClassSource("v2"))).toEqual(["start:v1", "stop:v1", "start:v2"])
    expect(await mount(dshObjectSource("v1"), dshObjectSource("v2"))).toEqual(["start:v1", "stop:v1", "start:v2"])
  })

  test("does not mount a named class export", async () => {
    const unknown = await run(dshNamedClassSource, (pkg) =>
      Effect.gen(function*() {
        const loaded = yield* loadProfile(optionsFor(pkg))
        return loaded.unknown
      }))
    expect(unknown).toEqual([{ _tag: "UnknownPlugin", id: "desk", name: "hot-room" }])
  })

  test("validates config declared next to a named apply before mounting", async () => {
    const loaded = await run(
      `
export const Config = {
  "~standard": { version: 1, vendor: "test", validate() { return { value: { version: "from config" } } } }
}
export function apply(ctx, config) { ctx.provide("hot-room", { version: config.version }) }
`,
      (pkg) =>
        Effect.gen(function*() {
          const profile = yield* loadProfile(optionsFor(pkg))
          return yield* profile.launched.registry.get(HotRoom)
        })
    )
    expect(loaded.version).toBe("from config")
  })
})
