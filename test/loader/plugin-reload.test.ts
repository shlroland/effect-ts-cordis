import { Plugin } from "@etsc/core"
import { decodePatches, loadProfile, reloadProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const HotRoom = Plugin.service<{ readonly version: string }>("hot-room")

const pluginSource = (version: string) =>
  [
    "import { Plugin } from \"@etsc/core\"",
    "const HotRoom = Plugin.service(\"hot-room\")",
    `export const plugin = () => Plugin.effect(HotRoom, function*() { return { version: ${JSON.stringify(version)} } })`
  ].join("\n") + "\n"

describe("reloadProfile with a changed plugin package", () => {
  // The plugin is written inside the repo so `@etsc/core` resolves from it.
  test("remounts a plugin whose source changed, with the new code", async () => {
    const dir = mkdtempSync(join(import.meta.dir, ".hot-room-"))
    const file = join(dir, "plugin.ts")
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hot-room", type: "module", main: "./plugin.ts" }))
    writeFileSync(file, pluginSource("v1"))
    const options = {
      layers: [Effect.runSync(decodePatches([{ insert: [{ id: "desk", name: "hot-room" }] }]))],
      packageDirs: new Map([["hot-room", dir]])
    }
    try {
      const versions = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const loaded = yield* loadProfile(options)
        const first = (yield* loaded.launched.registry.get(HotRoom)).version
        writeFileSync(file, pluginSource("v2"))
        const next = yield* reloadProfile(loaded, options, [file])
        const second = (yield* next.launched.registry.get(HotRoom)).version
        return [first, second]
      })))
      expect(versions).toEqual(["v1", "v2"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
