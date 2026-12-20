import { bootDsh } from "@etsc/app-boot"
import { layer } from "@etsc/loader"
import { Console, Effect, FileSystem } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"

const probe = `
import { appendFileSync } from "node:fs"

export const inject = ["cmdlineArgs", "profileContext"]
export function apply(ctx) {
  const [mode] = ctx.cmdlineArgs.get()
  const record = (event) => appendFileSync(ctx.profileContext.dir + "/events", event + "\\n")
  const appExit = ctx.get("appExit")
  const appReady = ctx.get("appReady")
  record("started")
  ctx.effect(() => () => record("released"))
  ctx.provide("probe", { mode })
  ctx.effect(() => appReady.onReady(() => {
    record("ready")
    appExit(0)
  }))
  if (mode === "early") appExit(23)
}
`

const run = Effect.fn("bootProbe")(function*(mode: "ready" | "missing" | "early") {
  const fs = yield* FileSystem.FileSystem
  const profileDir = yield* fs.makeTempDirectoryScoped()
  const pkg = join(profileDir, "node_modules", "boot-probe")
  yield* fs.makeDirectory(pkg, { recursive: true })
  yield* fs.writeFileString(
    join(profileDir, "package.json"),
    JSON.stringify({ dependencies: { "boot-probe": "1.0.0" } })
  )
  yield* fs.writeFileString(join(pkg, "package.json"), JSON.stringify({ name: "boot-probe", main: "./index.mjs" }))
  yield* fs.writeFileString(join(pkg, "index.mjs"), probe)
  yield* fs.writeFileString(join(profileDir, "cordis.yml"), "- id: probe\n  name: boot-probe\n")
  const events = fs.readFileString(join(profileDir, "events")).pipe(Effect.map((text) => text.trim().split("\n")))
  const options = {
    profileDir,
    dshHome: join(profileDir, "home"),
    args: [mode],
    requiredServices: mode === "missing" ? ["probe", "storage"] : ["probe"]
  }

  if (mode === "ready") {
    yield* Effect.scoped(Effect.gen(function*() {
      const profile = yield* bootDsh(options)
      const code = yield* profile.awaitExit.pipe(Effect.timeout("5 seconds"))
      assert.equal(code, 0)
      assert.deepEqual(yield* events, ["started", "ready"])
      yield* Console.log("Ready: exit", code, "| still mounted")
    }))
    assert.deepEqual(yield* events, ["started", "ready", "released"])
    yield* Console.log("Scope closed: released")
    return
  }

  const error = yield* Effect.flip(bootDsh(options))
  if (mode === "missing") {
    assert.equal(error._tag, "DshStartupError")
    assert.match(error.message, /Required service did not activate: storage/)
  } else {
    assert.equal(error._tag, "DshStartupExit")
    assert.equal(error.code, 23)
  }
  assert.deepEqual(yield* events, ["started", "released"])
  yield* Console.log(mode, error._tag, "| already released")
})

const program = Effect.gen(function*() {
  for (const mode of ["ready", "missing", "early"] as const) yield* Effect.scoped(run(mode))
})

await Effect.runPromise(program.pipe(Effect.provide(layer)))
