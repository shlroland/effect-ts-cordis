import { decodePatches, layer, loadProfile, reloadProfile } from "@etsc/loader"
import { Console, Effect, FileSystem } from "effect"
import assert from "node:assert/strict"
import { basename, dirname, join } from "node:path"

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const shared = join(root, "shared.mjs")
  const publish = (version: string) => fs.writeFileString(shared, `export const version = ${JSON.stringify(version)}`)
  yield* publish("v1")
  const packageDirs = new Map<string, string>()
  for (const name of ["reader", "writer", "timer"]) {
    const dir = join(root, name)
    packageDirs.set(name, dir)
    yield* fs.makeDirectory(dir)
    yield* fs.writeFileString(join(dir, "package.json"), JSON.stringify({ name, type: "module", main: "./index.mjs" }))
    const source = name === "timer" ? "const version = \"fixed\"" : "import { version } from \"../shared.mjs\""
    yield* fs.writeFileString(
      join(dir, "index.mjs"),
      `${source}
export function apply(ctx) {
  ctx.provide("${name}", { version })
}
`
    )
  }
  const entries = [...packageDirs.keys()].map((name) => ({ id: name, name }))
  const options = { packageDirs, layers: [yield* decodePatches([{ insert: entries }])] }
  const initial = yield* loadProfile(options)
  const ctx = initial.launched.cordis
  const reader = ctx.get("reader")
  const writer = ctx.get("writer")
  const timer = ctx.get("timer")
  assert.deepEqual(reader, { version: "v1" })
  assert.deepEqual(writer, { version: "v1" })
  assert.deepEqual(timer, { version: "fixed" })

  yield* publish("v2")
  const hits = yield* initial.moduleCache.dependents([shared])
  const affected = hits.map((file) => basename(dirname(file))).sort()
  assert.deepEqual(affected, ["reader", "writer"])
  yield* Console.log("Dependents:", affected.join(", "))

  const next = yield* reloadProfile(initial, options, [shared])
  assert.deepEqual(next.rolledBack, [])
  assert.equal(next.launched, initial.launched)
  assert.notEqual(ctx.get("reader"), reader)
  assert.notEqual(ctx.get("writer"), writer)
  assert.deepEqual(ctx.get("reader"), { version: "v2" })
  assert.deepEqual(ctx.get("writer"), { version: "v2" })
  assert.equal(ctx.get("timer"), timer)
  yield* Console.log("Reloaded: reader v2, writer v2")
  yield* Console.log("Same timer: true")
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)))
