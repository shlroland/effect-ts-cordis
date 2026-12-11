import { Plugin, Registry, ServiceConfig } from "@etsc/core"
import { decodePatches, loadProfile, type PluginFactory } from "@etsc/loader"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

const Room = Plugin.service("room")<{ readonly id: string }>()
const Seen = Plugin.service("seen")<{ readonly seen: string }>()

const patches = (input: unknown) => Effect.runSync(decodePatches(input))

const provider = (id: string) =>
  Plugin.effect(Room, function*() {
    return { id }
  })

const reader = () =>
  Plugin.requires(
    Plugin.effect(Seen, function*() {
      const room = yield* Room
      return { seen: room.id }
    }),
    [Room]
  )

const configReader = () =>
  Plugin.requires(
    Plugin.effect(Seen, function*() {
      const config = yield* ServiceConfig.ServiceConfig
      const fragment = yield* config.get("room")
      return { seen: String(fragment.suffix ?? "") }
    }),
    [Room]
  )

const catalog = (kind: "provider" | "reader" | "config"): ReadonlyMap<string, PluginFactory> =>
  new Map<string, PluginFactory>([
    ["provider", (entry) => provider(String((entry.config as { id?: string } | undefined)?.id ?? entry.id))],
    ["reader", () => kind === "config" ? configReader() : reader()]
  ])

const load = (rows: ReadonlyArray<unknown>, kind: "reader" | "config" = "reader") =>
  loadProfile({
    layers: [patches([{ insert: rows }])],
    catalog: catalog(kind)
  })

describe("entry isolate, inject, and intercept", () => {
  test("true gives each entry its own room for that service", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* load([
        { id: "a", name: "provider", config: { id: "a" }, isolate: { room: true } },
        { id: "b", name: "provider", config: { id: "b" }, isolate: { room: true } }
      ])
      const missing = yield* Effect.flip(loaded.launched.registry.get(Room))
      expect(missing).toBeInstanceOf(Registry.ServiceNotFound)
      expect(yield* loaded.launched.registry.get(Room, Symbol.for("etsc/profile/a/room"))).toEqual({ id: "a" })
      expect(yield* loaded.launched.registry.get(Room, Symbol.for("etsc/profile/b/room"))).toEqual({ id: "b" })
    })))
  })

  test("a shared label is one room, and inject waits there", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* load([
        { id: "source", name: "provider", config: { id: "shared" }, isolate: { room: "team" } },
        { id: "reader", name: "reader", isolate: { room: "team" }, inject: ["room"] }
      ])
      expect((yield* loaded.launched.registry.get(Seen)).seen).toBe("shared")
    })))
  })

  test("a group isolate is the room its children use", async () => {
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* load([
        {
          id: "team",
          name: "team",
          group: true,
          isolate: { room: "team" },
          config: [
            { id: "source", name: "provider", config: { id: "inside" } },
            { id: "reader", name: "reader", inject: ["room"] }
          ]
        }
      ])
      expect((yield* loaded.launched.registry.get(Room, "team")).id).toBe("inside")
      expect((yield* loaded.launched.registry.get(Seen)).seen).toBe("inside")
    })))
  })

  test("intercept and inject fragments are what the entry reads", async () => {
    const read = (row: unknown) =>
      Effect.scoped(Effect.gen(function*() {
        const loaded = yield* load([
          { id: "source", name: "provider", config: { id: "room" } },
          row
        ], "config")
        return (yield* loaded.launched.registry.get(Seen)).seen
      }))

    expect(
      await Effect.runPromise(read({
        id: "reader",
        name: "reader",
        intercept: { room: { suffix: "out" } },
        inject: ["room"]
      }))
    ).toBe("out")
    expect(
      await Effect.runPromise(read({
        id: "reader",
        name: "reader",
        inject: { room: { suffix: "in" } }
      }))
    ).toBe("in")
  })
})
