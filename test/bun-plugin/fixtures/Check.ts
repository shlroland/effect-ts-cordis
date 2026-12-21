import { Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { consumer, View } from "./Consumer.ts"
import { Store } from "./Store.ts"

test("infers separate waits for each node and retains explicit lifecycle-only waits", () => {
  const gate = Plugin.service("fixture/gate")<boolean>()
  const listener = Plugin.gen(function*() {
    return yield* View
  }).pipe(Plugin.requires(gate))
  const graph = Plugin.mergeAll(consumer, listener)
  expect(graph.nodes.map((node) => node.requirements.map((tag) => tag.pluginKey).sort())).toEqual([
    [Store.pluginKey],
    [gate.pluginKey, View.pluginKey]
  ])
  process.stdout.write("node requirements verified\n")
})

test("only hard dependencies left in the Effect environment become waits", () => {
  const local = Plugin.gen(function*() {
    yield* Effect.serviceOption(View)
    return yield* Store.pipe(Effect.provideService(Store, "local"))
  })
  expect(local.nodes[0]!.requirements).toEqual([])
})

test("leaves a shadowed Plugin.gen alone", () => {
  const Plugin = { gen: (fn: () => Generator) => fn }
  const result = Plugin.gen(function*() {
    return yield* Store
  })
  expect(typeof result).toBe("function")
})

test("the typed entry infers aliased PluginIds and preserves host requirements", async () => {
  const { run } = await import("./Auto.ts")
  await run()
})

test("rejects broad keys and self waits at the definition site", async () => {
  await expect(import("./Dynamic.ts")).rejects.toThrow("single literal service key")
  await expect(import("./Self.ts")).rejects.toThrow("cannot wait for itself")
})

test("conditional hard dependencies wait for both keys, and explicit lists keep their tags", () => {
  const choose = (first: boolean) =>
    Plugin.gen(function*() {
      return first ? yield* View : yield* Store
    })
  expect(choose(true).nodes[0]!.requirements.map((tag) => tag.pluginKey)).toEqual([Store.pluginKey, View.pluginKey])
  const listed = Plugin.gen([View], function*() {
    return yield* View
  })
  expect(listed.nodes[0]!.requirements[0]).toBe(View)
})

test("reloading an unchanged consumer picks up a new helper dependency", async () => {
  const dir = await mkdtemp(join(import.meta.dir, ".reload-"))
  const entry = join(dir, "Entry.ts")
  const helper = join(dir, "Helper.ts")
  try {
    await writeFile(
      entry,
      `
      import { Plugin } from "@etsc/bun-plugin/auto"
      import { read } from "./Helper.ts"
      export const graph = Plugin.gen(function*() { return yield* read })
    `
    )
    for (const key of ["first", "second"]) {
      await writeFile(
        helper,
        `
        import { Plugin } from "@etsc/core"
        export const read = Plugin.service("${key}")<string>()
      `
      )
      delete require.cache[helper]
      delete require.cache[entry]
      const { graph } = await import(entry)
      expect(graph.nodes[0].requirements[0].pluginKey).toBe(key)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)

test("inferred edits can exceed 64 KiB and preserve Unicode source positions", async () => {
  const dir = await mkdtemp(join(import.meta.dir, ".reload-"))
  const entry = join(dir, "Large.ts")
  const key = "service/" + "x".repeat(65536)
  try {
    await writeFile(
      entry,
      `
      import { Plugin } from "@etsc/bun-plugin/auto"
      const label = "🍃"
      const service = Plugin.service(${JSON.stringify(key)})<string>()
      export const graph = Plugin.gen(function*() { return label + (yield* service) })
    `
    )
    const { graph } = await import(entry)
    expect(graph.nodes[0].requirements[0].pluginKey).toBe(key)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
