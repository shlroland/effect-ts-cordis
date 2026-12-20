import { SessionManager, sessionManagerPlugin, SessionPersistence } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { Console, Effect, FileSystem } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"

type Compression = "none" | "zstd"

const launch = Effect.fn("launch")(function*(root: string, compression: Compression) {
  const storage = jsonlSessionPersistencePlugin({ root, compression })
  const host = yield* App.launch(Plugin.mergeAll(storage, sessionManagerPlugin()))
  const sessions = yield* host.registry.get(SessionManager)
  const persistence = yield* host.registry.get(SessionPersistence)
  return { sessions, persistence }
})

const question = { kind: "user", text: "A" } as const
const answer = { kind: "assistant", text: "C" } as const

const experiment = Effect.fn("experiment")(function*(compression: Compression) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const child = Bun.spawnSync([process.execPath, import.meta.path, "--write", root, compression], { stderr: "inherit" })
  assert.equal(child.exitCode, 0)

  const { id, filename, prefix } = yield* Effect.scoped(Effect.gen(function*() {
    const { sessions, persistence } = yield* launch(root, compression)
    assert.deepEqual(yield* sessions.list, [])
    const ids = yield* persistence.list
    assert.equal(ids.length, 1)
    const id = ids[0]!
    const filename = join(root, id + (compression === "none" ? ".jsonl" : ".jsonl.zstd"))
    const prefix = yield* fs.readFile(filename)
    const session = yield* sessions.resume(id)
    assert.deepEqual(yield* session.history, [question])
    yield* session.append({ kind: "assistant", text: "B" })
    return { id, filename, prefix }
  }))

  const valid = yield* fs.readFile(filename)
  const damaged = Buffer.from(valid)
  const index = damaged.length - (compression === "none" ? 2 : 1)
  damaged[index] = damaged[index]! ^ 1
  yield* fs.writeFile(filename, damaged)
  yield* Effect.scoped(Effect.gen(function*() {
    const { sessions } = yield* launch(root, compression)
    const failure = yield* Effect.flip(sessions.resume(id))
    assert.equal(failure._tag, "SessionError")
    assert.ok(damaged.equals(yield* fs.readFile(filename)))
  }))
  yield* Console.log(compression, "corrupt batch: rejected, file unchanged")

  yield* fs.writeFile(filename, valid.subarray(0, -1))
  yield* Effect.scoped(Effect.gen(function*() {
    const { sessions } = yield* launch(root, compression)
    const session = yield* sessions.resume(id)
    assert.deepEqual(yield* fs.readFile(filename), prefix)
    assert.deepEqual(yield* session.history, [question])
    yield* session.append(answer)
  }))
  const { sessions } = yield* launch(root, compression)
  const session = yield* sessions.resume(id)
  assert.deepEqual(yield* session.history, [question, answer])
  assert.deepEqual((yield* session.records).map(({ seq }) => seq), [0, 1])
  yield* Console.log(compression, "missing last byte: restored A, appended C, reopened A + C")
})

const program = Effect.gen(function*() {
  const [, , mode, root, compression] = process.argv
  if (mode === "--write") {
    assert.ok(root && (compression === "none" || compression === "zstd"))
    const { sessions } = yield* launch(root, compression)
    const session = yield* sessions.create
    yield* session.append(question)
    return
  }
  for (const format of ["none", "zstd"] as const) yield* Effect.scoped(experiment(format))
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)))
