import { Plugin } from "@etsc/core"
import { decodePatches, loadProfile } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"

const Room = Plugin.service("room")<{ readonly id: string }>()
const pluginDir = join(import.meta.dir, "fixtures/room-plugin")

describe("loadProfile from a package", () => {
  test("loads the plugin export when the catalog has no factory", async () => {
    const layers = [Effect.runSync(decodePatches([{
      insert: [{ id: "desk", name: "room-plugin" }]
    }]))]
    const id = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadProfile({
        layers,
        packageDirs: new Map([["room-plugin", pluginDir]])
      })
      expect(loaded.unknown).toEqual([])
      return (yield* loaded.launched.registry.get(Room)).id
    })))

    expect(id).toBe("desk")
  })
})
