import {
  AgentLoop,
  type AgentLoopEvents,
  Llm,
  Model,
  plugin as agentRuntimePlugin,
  type Session,
  SessionManager,
  TurnId
} from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { workspaceInstructionsPlugin, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { LanguageModel, type Prompt, type Response } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { modelStream } from "../agent/model-stream.ts"

const setup = Effect.fnUntraced(function*(options: { maxTotalBytes?: number } = {}) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const app = join(root, "app")
  yield* fs.makeDirectory(app)
  yield* fs.writeFileString(join(root, "AGENTS.md"), "Base rule")
  yield* fs.writeFileString(join(app, "AGENTS.md"), "App rule")
  yield* fs.writeFileString(join(app, "a.ts"), "original")
  const { registry, events } = yield* App.launch(Plugin.mergeAll(
    memorySessionPersistencePlugin(),
    agentRuntimePlugin({ config: { systemPrompt: "Stable prefix" } }),
    workspacePlugin({ cwd: root }),
    workspaceToolsPlugin(),
    workspaceInstructionsPlugin(options)
  ))
  const manager = yield* registry.get(SessionManager)
  const session = yield* manager.create
  const loop = yield* registry.get(AgentLoop)
  const requests: Array<Prompt.Prompt["content"]> = []
  const batches: Array<Array<Response.StreamPartEncoded>> = []
  const model = yield* LanguageModel.make({
    generateText: () => Effect.die("Expected streaming"),
    streamText: ({ prompt }) =>
      modelStream(Effect.sync(() => {
        requests.push(prompt.content)
        return batches.shift() ?? [{ type: "text-delta", id: "answer", delta: "Done" }]
      }))
  })
  const llm = yield* registry.get(Llm)
  const ref = Model.make({ providerId: "test", id: "test" })
  yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
  const run = (target: Session = session, turnId = TurnId.make(randomUUID())) =>
    loop.runTurn({ session: target, model: ref, text: "Inspect", turnId })
  return { fs, root, app, manager, session, requests, batches, run, events: Events.typed<AgentLoopEvents>(events) }
})

const read = (id: string, path: string) => ({ type: "tool-call" as const, id, name: "read", params: { path } })
const contexts = (session: Session) =>
  session.contextHistory.pipe(
    Effect.map((history) => history.filter((event) => event.kind === "context").map((event) => event.text))
  )

test("a nested rule beyond the active budget leaves the baseline and tool result usable", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { session, batches, requests, run } = yield* setup({ maxTotalBytes: 64 })
      batches.push([read("bounded", "app/a.ts")])
      yield* run()
      expect(yield* contexts(session)).toHaveLength(1)
      expect((yield* contexts(session))[0]).toContain("Base rule")
      expect(requests[1]?.at(-1)?.role).toBe("tool")
    })).pipe(Effect.provide(layer))
  ))

test("parallel reads append applicable instructions once after all results and preserve the request prefix", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, session, requests, batches, run } = yield* setup()
      const cursor = join(root, ".cursor", "rules")
      const claude = join(root, ".claude", "rules")
      yield* fs.makeDirectory(cursor, { recursive: true })
      yield* fs.makeDirectory(claude, { recursive: true })
      yield* fs.writeFileString(join(cursor, "code.mdc"), "---\nglobs: '**/*.{ts,tsx}, **/*.js'\n---\nTS rule")
      yield* fs.writeFileString(join(claude, "app.md"), "---\npaths:\n  - 'app/**'\n---\nClaude rule")
      yield* fs.writeFileString(join(claude, "base.md"), "Global Claude rule")
      yield* fs.writeFileString(join(claude, "other.md"), "---\npaths: ['other/**']\n---\nUnrelated")
      batches.push([read("a", "app/a.ts"), read("b", "app/a.ts")], [read("c", "app/a.ts")])
      yield* run()
      expect(requests).toHaveLength(3)
      expect(requests[0]?.map((message) => message.role)).toEqual(["system", "user"])
      expect(requests[0]?.[1]).toMatchObject({
        content: [{ text: "Inspect" }, { text: expect.stringContaining("Base rule") }]
      })
      expect(requests[0]).toEqual(requests[1]?.slice(0, requests[0]?.length))
      expect(requests[1]).toEqual(requests[2]?.slice(0, requests[1]?.length))
      expect(requests[1]?.slice(-3).map((message) => message.role)).toEqual(["assistant", "tool", "user"])
      expect(requests[2]?.at(-1)?.role).toBe("tool")
      const messages = yield* contexts(session)
      expect(messages).toHaveLength(2)
      expect(messages[0]).toContain("Global Claude rule")
      expect(messages[0]).not.toContain("App rule")
      expect(messages[1]?.match(/App rule/g)).toHaveLength(1)
      expect(messages[1]).toContain("TS rule")
      expect(messages[1]).toContain("Claude rule")
      expect(messages[1]).not.toContain("Unrelated")
      expect(messages[1]).not.toContain("Base rule")
      expect(JSON.stringify(requests)).not.toContain("workspace-instructions")
    })).pipe(Effect.provide(layer))
  ))

test("only successful in-workspace results activate rules and each session and revert use their own history", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, root, app, session, manager, run, batches } = yield* setup()
      const outside = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(join(outside, "AGENTS.md"), "Outside")
      yield* fs.writeFileString(join(outside, "file"), "Data")
      yield* fs.symlink(join(outside, "file"), join(root, "alias"))
      batches.push([read("failed", "app/missing"), read("external", "alias")])
      yield* run()
      expect(yield* contexts(session)).toHaveLength(1)
      const turn = TurnId.make(randomUUID())
      batches.push([{ type: "tool-call", name: "write", id: "write", params: { path: "app/b", content: "b" } }])
      yield* run(session, turn)
      expect((yield* contexts(session))[1]).toContain("App rule")
      const other = yield* manager.create
      yield* run(other)
      expect(yield* contexts(other)).toHaveLength(1)
      yield* session.revertBefore(turn)
      yield* fs.remove(join(app, "AGENTS.md"))
      yield* fs.writeFileString(join(app, "CLAUDE.md"), "Fallback rule")
      batches.push([{
        type: "tool-call",
        name: "edit",
        id: "edit",
        params: { path: "app/a.ts", oldText: "original", newText: "edited" }
      }])
      yield* run()
      expect((yield* contexts(session))[1]).toContain("Fallback rule")
      expect((yield* contexts(session)).join(" ")).not.toContain("App rule")
    })).pipe(Effect.provide(layer))
  ))

test("rule replacement and removal are durable deltas with no repeated unchanged text", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, app, session, requests, batches, run } = yield* setup()
      batches.push([read("first", "app/a.ts")])
      yield* run()
      yield* fs.writeFileString(join(app, "AGENTS.md"), "Updated rule")
      yield* run()
      yield* run()
      yield* fs.remove(join(app, "AGENTS.md"))
      yield* run()
      const messages = yield* contexts(session)
      expect(messages).toHaveLength(4)
      expect(messages[2]).toContain("Replace the previous instructions")
      expect(messages[2]).toContain("Updated rule")
      expect(messages[3]).toContain("Instructions from \"app/AGENTS.md\" no longer apply.")
      expect(requests[1]).toEqual(requests.at(-1)?.slice(0, requests[1]?.length))
    })).pipe(Effect.provide(layer))
  ))

test("reopening a persisted session reuses visible instructions and detects changes on disk", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const file = join(root, "AGENTS.md")
      yield* fs.writeFileString(file, "Original")
      const open = Effect.fnUntraced(function*(id: string | undefined) {
        const { registry } = yield* App.launch(Plugin.mergeAll(
          jsonlSessionPersistencePlugin({ root: join(root, "sessions") }),
          agentRuntimePlugin(),
          workspacePlugin({ cwd: root }),
          workspaceInstructionsPlugin()
        ))
        const manager = yield* registry.get(SessionManager)
        const session = yield* (id ? manager.resume(id) : manager.create)
        if (!id) yield* session.enqueueContext({ source: "test", text: "Startup notice" })
        const llm = yield* registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected streaming"),
          streamText: () => modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: "Done" }]))
        })
        const ref = Model.make({ providerId: "test", id: "test" })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const loop = yield* registry.get(AgentLoop)
        yield* loop.runTurn({ session, model: ref, text: "Continue" })
        return { id: session.id, messages: yield* contexts(session) }
      }, Effect.scoped)
      const first = yield* open(undefined)
      expect(first.messages[1]).toBe("Startup notice")
      expect((yield* open(first.id)).messages).toEqual(first.messages)
      yield* fs.writeFileString(file, "New version")
      const resumed = yield* open(first.id)
      expect(resumed.messages).toHaveLength(3)
      expect(resumed.messages[2]).toContain("New version")
    })).pipe(Effect.provide(layer))
  ))

test("request refresh after compaction restores the baseline and later reads rediscover nested rules", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { events, session, requests, batches, run } = yield* setup()
      batches.push([read("first", "app/a.ts")])
      yield* run()
      const boundary = (yield* session.currentRecords).at(-1)!
      yield* events.on(
        "etsc/agent/pre-step",
        Effect.fnUntraced(function*(step) {
          const state = yield* session.historyState
          yield* session.commitCompaction!(
            { sessionId: session.id, segmentId: state.currentSegmentId, nextSeq: state.nextSeq },
            { version: 1, operationId: randomUUID(), coversThrough: boundary.seq, summary: "Inspected project." }
          )
          yield* step.refreshRequest
          yield* step.refreshRequest
        }),
        { once: true }
      )
      batches.push([read("again", "app/a.ts")])
      yield* run()
      expect(JSON.stringify(requests[2])).toContain("Base rule")
      expect(JSON.stringify(requests[2])).not.toContain("App rule")
      expect(JSON.stringify(requests[3])).toContain("App rule")
      expect(yield* contexts(session)).toHaveLength(2)
    })).pipe(Effect.provide(layer))
  ))
