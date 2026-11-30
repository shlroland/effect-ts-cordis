import type { Instance } from "@etsc/core"
import { decodePatches, loadProfile, PluginModuleError, reloadProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  dependencySource,
  failsToActivate,
  failsToImport,
  type HotPackage,
  HotRoom,
  makeHotPackage,
  readsDependency,
  versioned
} from "./fixtures/hot-plugin.ts"

const optionsFor = (pkg: HotPackage) => ({
  layers: [Effect.runSync(decodePatches([{ insert: [{ id: "desk", name: "hot-room" }] }]))],
  packageDirs: new Map([["hot-room", pkg.dir]])
})

const childId = (root: Instance.Instance, name: string) =>
  Effect.gen(function*() {
    const children = yield* root.children
    return children.find((child) => child.name === name)?.id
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

  test("keeps the previous plugin running when its replacement cannot be imported", async () => {
    const result = await run(versioned("v1"), (pkg) =>
      Effect.gen(function*() {
        const options = optionsFor(pkg)
        const loaded = yield* loadProfile(options)
        const before = yield* childId(loaded.launched.root, "desk")
        pkg.write(failsToImport())
        const error = yield* Effect.flip(reloadProfile(loaded, options, [pkg.entry]))
        const running = (yield* loaded.launched.registry.get(HotRoom)).version
        const kept = (yield* childId(loaded.launched.root, "desk")) === before
        pkg.write(versioned("v3"))
        const recovered = yield* reloadProfile(loaded, options, [pkg.entry])
        return {
          isModuleError: error instanceof PluginModuleError,
          running,
          kept,
          recovered: (yield* recovered.launched.registry.get(HotRoom)).version
        }
      }))
    expect(result).toEqual({ isModuleError: true, running: "v1", kept: true, recovered: "v3" })
  })
})
