import { plugin, SessionManager, TurnId } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { Console, Effect, FileSystem } from "effect"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

const run = Effect.fn("sessionExample")(function*(root: string, turnId: TurnId, id?: string, phase?: string) {
  const storage = jsonlSessionPersistencePlugin({ root, compression: "none" })
  const host = yield* App.launch(Plugin.mergeAll(storage, plugin()))
  const sessions = yield* host.registry.get(SessionManager)
  if (!id) {
    const session = yield* sessions.create
    yield* session.append({ kind: "turn-started", turnId })
    yield* session.append({ kind: "user", text: "Save the note" })
    yield* session.append({ kind: "tool-queued", id: "call-1", name: "save", input: { text: "Hello" } })
    yield* session.append({ kind: "tool-started", id: "call-1" })
    yield* Console.log(session.id)
    return
  }

  const session = yield* sessions.resume(id)
  const history = yield* session.history
  const records = yield* session.records
  assert.equal(records.length, 6)
  if (phase === "reverted") {
    assert.deepEqual(history, [])
    assert.equal((yield* session.currentRecords).length, 0)
    yield* Console.log("After revert: 6 stored records, 0 current records")
    return
  }
  assert.deepEqual(history.map((event) => event.kind), ["user", "assistant", "tool-result", "turn-failed"])
  const result = history[2]
  assert.ok(result?.kind === "tool-result" && result.result.kind === "failure")
  assert.match(result.result.message, /outcome unknown/)
  if (phase === "recover") {
    yield* Console.log("Recovered history:", history.map((event) => event.kind).join(", "))
    yield* Console.log(result.result.message)
  } else {
    yield* Console.log("Reopened:", records.length, "records")
    yield* session.revertBefore(turnId)
  }
})

const demo = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const turnId = randomUUID()
  const launch = (...args: Array<string>) => {
    const child = Bun.spawnSync([process.execPath, import.meta.path, root, turnId, ...args], { stderr: "inherit" })
    assert.equal(child.exitCode, 0)
    return child.stdout.toString().trim()
  }
  const id = launch()
  assert.ok(id)
  for (const phase of ["recover", "reopen", "reverted"]) yield* Console.log(launch(id, phase))
})

const [, , root, turn, id, phase] = process.argv
const program = Effect.gen(function*() {
  if (root && turn) return yield* run(root, TurnId.make(turn), id, phase)
  return yield* demo
})
await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)))
