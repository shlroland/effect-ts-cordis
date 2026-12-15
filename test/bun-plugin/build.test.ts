import { Plugin } from "@etsc/bun-plugin/auto"
import { requirements } from "@etsc/bun-plugin/build"
import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

test("a typed constructor without the transform fails before mounting", () => {
  const db = Plugin.service("test/db")<string>()
  expect(() =>
    Plugin.gen(function*() {
      return yield* db
    })
  ).toThrow(Plugin.InvalidRequirement)
})

test("Bun.build emits the waits and the bundle runs without a preload", async () => {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, "fixtures/Auto.ts")],
    target: "bun",
    external: ["@etsc/core", "effect"],
    plugins: [requirements]
  })
  const folder = await mkdtemp(join(import.meta.dir, ".bundle-"))
  try {
    const file = join(folder, "Auto.mjs")
    await writeFile(file, await built.outputs[0]!.text())
    const { run } = await import(file)
    await run()
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 60_000)
