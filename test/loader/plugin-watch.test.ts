import { type LoadedProfile, watchProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect, Option, Ref } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { eventually } from "./fixtures/eventually.ts"
import {
  dependencySource,
  failsToActivate,
  failsToImport,
  type HotPackage,
  HotRoom,
  makeHotPackage,
  readsDependency,
  readsOutside,
  versioned
} from "./fixtures/hot-plugin.ts"

/** The running version, or `undefined` while a reload has the plugin unmounted. */
const versionIfMounted = (current: Ref.Ref<LoadedProfile>) =>
  Effect.gen(function*() {
    const loaded = yield* Ref.get(current)
    const found = yield* Effect.option(loaded.launched.registry.get(HotRoom))
    return Option.isSome(found) ? found.value.version : undefined
  })

const deskId = (current: Ref.Ref<LoadedProfile>) =>
  Effect.gen(function*() {
    const loaded = yield* Ref.get(current)
    return (yield* loaded.launched.root.children).find((child) => child.name === "desk")?.id
  })

/** A profile that mounts `hot-room` from `pkg`, watched while `body` runs. */
const watching = async <A>(
  initial: string,
  body: (pkg: HotPackage, current: Ref.Ref<LoadedProfile>) => Effect.Effect<A>
) => {
  const profileDir = mkdtempSync(join(tmpdir(), "etsc-loader-watch-plugin-"))
  writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "hot" }))
  writeFileSync(join(profileDir, "cordis.yml"), "- id: desk\n  name: hot-room\n")
  const pkg = makeHotPackage(initial)
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const current = yield* watchProfile({
        dir: profileDir,
        layers: [],
        packageDirs: new Map([["hot-room", pkg.dir]])
      })
      return yield* body(pkg, current)
    })))
  } finally {
    pkg.remove()
    rmSync(profileDir, { recursive: true, force: true })
  }
}

describe("watchProfile on plugin sources", () => {
  test("replaces a plugin each time its source changes", async () => {
    const versions = await watching(versioned("v1"), (pkg, current) =>
      Effect.gen(function*() {
        const first = yield* versionIfMounted(current)
        pkg.write(versioned("v2"))
        const second = yield* eventually(versionIfMounted(current), (value) => value === "v2")
        pkg.write(versioned("v3"))
        const third = yield* eventually(versionIfMounted(current), (value) => value === "v3")
        return [first, second, third]
      }))
    expect(versions).toEqual(["v1", "v2", "v3"])
  })

  test("reloads a plugin when a file it imports changes", async () => {
    const versions = await watching(readsDependency(), (pkg, current) =>
      Effect.gen(function*() {
        const first = yield* versionIfMounted(current)
        pkg.writeDependency(dependencySource("d2"))
        const second = yield* eventually(versionIfMounted(current), (value) => value === "d2")
        return [first, second]
      }))
    expect(versions).toEqual(["d1", "d2"])
  })

  test("runs the previous plugin again when the new one fails to activate, and recovers on the next fix", async () => {
    const result = await watching(versioned("v1"), (pkg, current) =>
      Effect.gen(function*() {
        pkg.write(failsToActivate())
        const rolledBack = yield* eventually(
          Effect.gen(function*() {
            return { version: yield* versionIfMounted(current), failures: (yield* Ref.get(current)).rolledBack.length }
          }),
          (value) => value.failures === 1
        )
        pkg.write(versioned("v4"))
        const recovered = yield* eventually(versionIfMounted(current), (value) => value === "v4")
        return { rolledBack, recovered, failuresAfter: (yield* Ref.get(current)).rolledBack.length }
      }))
    expect(result).toEqual({ rolledBack: { version: "v1", failures: 1 }, recovered: "v4", failuresAfter: 0 })
  })

  test("stops the previous plugin when the new source cannot be imported, and recovers on the next fix", async () => {
    const result = await watching(versioned("v1"), (pkg, current) =>
      Effect.gen(function*() {
        pkg.write(failsToImport())
        const stopped = yield* eventually(
          Effect.gen(function*() {
            return {
              version: yield* versionIfMounted(current),
              failures: (yield* Ref.get(current)).rolledBack.length
            }
          }),
          (value) => value.failures === 1 && value.version === undefined
        )
        pkg.write(versioned("v5"))
        const recovered = yield* eventually(versionIfMounted(current), (value) => value === "v5")
        return { stopped, recovered }
      }))
    expect(result).toEqual({ stopped: { version: undefined, failures: 1 }, recovered: "v5" })
  })

  test("reloads a plugin when a file outside its package changes", async () => {
    const sharedDir = mkdtempSync(join(import.meta.dir, ".hot-shared-"))
    const shared = join(sharedDir, "dep.ts")
    writeFileSync(shared, dependencySource("out-1"))
    try {
      const versions = await watching(versioned("v1"), (pkg, current) =>
        Effect.gen(function*() {
          const spec = relative(pkg.dir, shared).split(sep).join("/")
          pkg.write(readsOutside(spec))
          const first = yield* eventually(versionIfMounted(current), (value) => value === "out-1")
          // Rewrite until the new value shows. A write can land before the watcher is live on macOS, and a rewrite of the
          // same contents is harmless.
          const second = yield* eventually(
            Effect.sync(() => writeFileSync(shared, dependencySource("out-2"))).pipe(
              Effect.andThen(versionIfMounted(current))
            ),
            (value) => value === "out-2"
          )
          return [first, second]
        }))
      expect(versions).toEqual(["out-1", "out-2"])
    } finally {
      rmSync(sharedDir, { recursive: true, force: true })
    }
  })

  test("ignores changes below node_modules and files that are not sources", async () => {
    const result = await watching(versioned("v1"), (pkg, current) =>
      Effect.gen(function*() {
        // Let the setup writes settle first. The watcher can report them late on macOS, and that reload is not under test.
        pkg.write(versioned("v2"))
        yield* eventually(versionIfMounted(current), (value) => value === "v2")
        yield* Effect.sleep("500 millis")
        const before = yield* deskId(current)
        mkdirSync(join(pkg.dir, "node_modules", "dep"), { recursive: true })
        writeFileSync(join(pkg.dir, "node_modules", "dep", "index.js"), "export const x = 1\n")
        writeFileSync(join(pkg.dir, "notes.txt"), "scratch\n")
        yield* Effect.sleep("500 millis")
        const unchanged = (yield* deskId(current)) === before
        // A real source change still lands afterwards.
        pkg.write(versioned("v6"))
        const reloaded = yield* eventually(versionIfMounted(current), (value) => value === "v6")
        return { unchanged, reloaded }
      }))
    expect(result).toEqual({ unchanged: true, reloaded: "v6" })
  })
})
