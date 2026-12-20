import { Agents, compactionRecord, Llm, Model, plugin, type Session, SessionManager, TurnId } from "@etsc/agent-runtime"
import { contextCompactionPlugin } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { Console, Effect, FileSystem, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"

const old = "Use SQLite. " + "draft ".repeat(2000)
const recent = "Keep the database local."
const summary = "Decision: SQLite."

const addTurn = Effect.fn("addTurn")(function*(session: Session, text: string) {
  const turnId = TurnId.make(randomUUID())
  yield* session.append({ kind: "turn-started", turnId })
  yield* session.append({ kind: "user", text })
  yield* session.append({ kind: "assistant", text: "OK" })
  yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
})

const launch = (root: string) =>
  App.launch(Plugin.mergeAll(
    jsonlSessionPersistencePlugin({ root, compression: "none" }),
    plugin(),
    contextCompactionPlugin({
      provider: "local",
      model: "summary",
      summaryWindow: 8000,
      summaryOutputReserve: 300,
      keepRecentTurns: 1,
      automatic: { contextWindow: 3000, outputReserve: 300 }
    })
  ))

const program = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const id = yield* Effect.scoped(Effect.gen(function*() {
    const host = yield* launch(root)
    const agents = yield* host.registry.get(Agents)
    const llm = yield* host.registry.get(Llm)
    const model = yield* LanguageModel.make({
      generateText: ({ prompt }) => {
        const input = JSON.stringify(prompt)
        assert.ok(input.includes(old))
        assert.ok(!input.includes(recent))
        return Effect.succeed([
          { type: "text", text: summary },
          { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
        ])
      },
      streamText: ({ prompt }) => {
        const input = JSON.stringify(prompt)
        assert.ok(input.includes(summary) && input.includes(recent) && input.includes("Continue"))
        assert.ok(!input.includes("draft"))
        return Stream.make(
          { type: "text-delta", id: "reply", delta: "OK" },
          { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
        )
      }
    })
    const ref = Model.make({ providerId: "local", id: "chat" })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    const agent = yield* agents.create({ model: ref })
    const session = agent.session
    yield* addTurn(session, old)
    yield* addTurn(session, recent)
    assert.equal(yield* agent.send("Continue"), "OK")
    yield* Console.log("Chat input: summary + recent turn + Continue")
    assert.ok(JSON.stringify(yield* session.history).includes(old))
    return session.id
  }))

  const host = yield* launch(root)
  const sessions = yield* host.registry.get(SessionManager)
  const session = yield* sessions.resume(id)
  const commits = (yield* session.currentRecords).filter((entry) => entry.type === compactionRecord)
  assert.equal(commits.length, 1)
  assert.partialDeepStrictEqual(commits[0]?.data, { coversThrough: 3, summary })
  const history = yield* session.history
  const context = yield* session.contextHistory
  assert.equal(history.length, 6)
  assert.equal(context.length, 5)
  assert.ok(JSON.stringify(history).includes(old))
  assert.ok(JSON.stringify(context).includes(summary) && !JSON.stringify(context).includes("draft"))
  yield* Console.log("Reopened: 1 summary, 6 history messages, 5 context messages")
})

await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(layer)))
