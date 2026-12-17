import { attach } from "@etsc/agent-headless"
import { Agents, Llm, Model, SessionManager, Tools, TurnId, withOutput } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { layer } from "@etsc/loader"
import { SessionId, SessionPersistence } from "@etsc/session-persistence"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { modelStream } from "./model-stream.ts"

const ref = Model.make({ providerId: "test", id: "test" })
const installAnchor = join(import.meta.dir, "profile", "package.json")

const makeProfile = Effect.fnUntraced(
  function*(compression: "none" | "zstd", automaticCompaction = false, previewBytes?: number) {
    const fs = yield* FileSystem.FileSystem
    const profileDir = yield* fs.makeTempDirectoryScoped()
    const root = join(profileDir, "sessions")
    yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
    yield* fs.writeFileString(
      join(profileDir, "profile.toml"),
      `
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"

[[plugins]]
id = "session-persistence"
name = "@etsc/session-persistence-jsonl"
[plugins.config]
root = ${JSON.stringify(root)}
${compression === "none" ? "compression = \"none\"" : ""}
${
        automaticCompaction
          ? `[[plugins]]
id = "compaction"
name = "@etsc/context-compaction"
[plugins.config]
provider = "test"
model = "summary"
summaryWindow = 8000
summaryOutputReserve = 300
keepRecentTurns = 1
${previewBytes === undefined ? "" : `toolResultPreviewBytes = ${previewBytes}`}
[plugins.config.automatic]
contextWindow = 2820
outputReserve = 200`
          : ""
      }
`
    )
    return { profile: { profileDir, installAnchor }, root }
  }
)

test("a completed assistant round-trips usage in the same JSONL record and keeps it out of prompts", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("none")
      const usage = {
        inputTokens: { total: 12000, uncached: 8900, cacheRead: 3000, cacheWrite: 100 },
        outputTokens: { total: 55, text: 5, reasoning: 50 }
      }
      const saved = yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const llm = yield* launched.registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected a streaming request"),
          streamText: () =>
            Stream.make(
              { type: "text-delta", id: "reply", delta: "Done" },
              { type: "finish", reason: "stop", usage }
            )
        })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const agent = yield* (yield* launched.registry.get(Agents)).create({ model: ref })
        expect(yield* agent.send("Begin")).toBe("Done")
        const records = yield* agent.session.records
        expect(records).toHaveLength(4)
        expect(records[2]?.data).toMatchObject({
          kind: "assistant",
          usage: {
            ...usage,
            segmentId: (yield* agent.session.historyState).currentSegmentId,
            messageCount: 1,
            digest: expect.stringMatching(/^[a-f0-9]{64}$/)
          }
        })
        return { id: agent.session.id, records }
      }))
      const { launched } = yield* boot(profile)
      const llm = yield* launched.registry.get(Llm)
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) => {
          expect(JSON.stringify(prompt)).not.toContain("inputTokens")
          expect(prompt.content).toHaveLength(3)
          return modelStream(Effect.succeed([{ type: "text-delta", id: "reply", delta: "Continued" }]))
        }
      })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
      const agent = yield* (yield* launched.registry.get(Agents)).create({
        model: ref,
        sessionId: saved.id
      })
      expect(yield* agent.session.records).toEqual(saved.records)
      expect(yield* agent.send("Continue")).toBe("Continued")
      expect((yield* agent.session.history).at(-1)).not.toHaveProperty("usage")
    })).pipe(Effect.provide(layer))
  )
})

test("failed model responses survive reopening without replaying partial output or pending tool calls", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("zstd")
      const id = yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const agents = yield* launched.registry.get(Agents)
        const llm = yield* launched.registry.get(Llm)
        const tools = yield* launched.registry.get(Tools)
        let executions = 0
        yield* tools.register({
          name: "count",
          description: "Increment a counter",
          inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
          run: () => Effect.sync(() => ++executions)
        })
        const usage = { inputTokens: { total: 100 }, outputTokens: { total: 9 } }
        const overflow = new AiError.AiError({
          module: "test",
          method: "streamText",
          reason: new AiError.InvalidRequestError({
            metadata: { "openai-compat": { errorCode: "context_length_exceeded" } }
          })
        })
        let streamAttempts = 0
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected a streaming request"),
          streamText: () => {
            const attempt = streamAttempts++
            if (attempt === 2) return Stream.fail(overflow)
            if (attempt === 4) {
              return Stream.make(
                { type: "reasoning-delta", id: "reasoning", delta: "Buffered reasoning" },
                { type: "text-delta", id: "reply", delta: "Buffered reply" },
                { type: "finish", reason: "length", usage }
              )
            }
            if (attempt === 3) {
              return Stream.make(
                { type: "text-delta", id: "reply", delta: "Partial tools" },
                { type: "tool-params-start", id: "cut", name: "count" },
                { type: "tool-params-delta", id: "cut", delta: "{" }
              )
            }
            return Stream.make(
              { type: "reasoning-delta", id: "reasoning", delta: "Thinking" },
              { type: "text-delta", id: "reply", delta: `Partial ${attempt}` },
              { type: "tool-params-start", id: "cut", name: "count" },
              { type: "tool-params-delta", id: "cut", delta: "{" },
              attempt === 0
                ? { type: "error", error: new Error("Connection lost") }
                : { type: "finish", reason: "length", usage }
            )
          }
        })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const agent = yield* agents.create({ model: ref })
        const shown: Array<string> = []
        const collect = withOutput((delta) => shown.push(delta.text))
        expect(yield* agent.send("Stream error").pipe(collect, Effect.flip)).toMatchObject({
          message: "Connection lost"
        })
        expect(yield* agent.send("Stream length").pipe(collect, Effect.flip)).toMatchObject({ reason: "output-limit" })
        expect(yield* agent.send("Context overflow").pipe(collect, Effect.flip)).toMatchObject({
          reason: "context-overflow"
        })
        expect(yield* agent.send("Tool stream ended early").pipe(collect, Effect.flip)).toMatchObject({
          message: "Model stream ended before completing its tool calls"
        })
        expect(yield* agent.send("Buffered length").pipe(Effect.flip)).toMatchObject({ reason: "output-limit" })
        expect(shown).toEqual(["Thinking", "Partial 0", "Thinking", "Partial 1", "Partial tools"])
        expect(executions).toBe(0)
        return agent.session.id
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const agents = yield* launched.registry.get(Agents)
        const llm = yield* launched.registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected a streaming request"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              const inputs = [
                "Stream error",
                "Stream length",
                "Context overflow",
                "Tool stream ended early",
                "Buffered length",
                "Continue"
              ]
              expect(prompt.content).toMatchObject([{
                role: "user",
                content: inputs.map((text) => ({ type: "text", text }))
              }])
              expect(prompt.content).toHaveLength(1)
              return [{ type: "text-delta", id: "reply", delta: "Recovered" }]
            }))
        })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const agent = yield* agents.create({ model: ref, sessionId: id })
        const history = yield* agent.session.history
        expect(history.filter(({ kind }) => kind === "assistant-incomplete")).toEqual([
          {
            kind: "assistant-incomplete",
            reason: "failed",
            text: "Partial 0",
            content: [{ type: "reasoning", text: "Thinking" }, { type: "text", text: "Partial 0" }]
          },
          {
            kind: "assistant-incomplete",
            reason: "output-limit",
            text: "Partial 1",
            content: [{ type: "reasoning", text: "Thinking" }, { type: "text", text: "Partial 1" }]
          },
          {
            kind: "assistant-incomplete",
            reason: "failed",
            text: "Partial tools",
            content: [{ type: "text", text: "Partial tools" }]
          },
          {
            kind: "assistant-incomplete",
            reason: "output-limit",
            text: "Buffered reply",
            content: [{ type: "reasoning", text: "Buffered reasoning" }, { type: "text", text: "Buffered reply" }]
          }
        ])
        expect(history.filter(({ kind }) => kind === "turn-failed")).toHaveLength(5)
        expect(yield* agent.send("Continue")).toBe("Recovered")
      }))
    })).pipe(Effect.provide(layer))
  )
})

for (const compression of ["none", "zstd"] as const) {
  test(`profile restores a reverted ${compression} session and continues through AgentLoop`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const { profile, root } = yield* makeProfile(compression)
        const saved = yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const manager = yield* launched.registry.get(SessionManager)
          const persistence = yield* launched.registry.get(SessionPersistence)
          const session = yield* manager.create
          const id = SessionId.make(session.id)
          expect(yield* persistence.list).toEqual([id])
          expect(yield* persistence.open(id).pipe(Effect.flip)).toMatchObject({
            message: expect.stringContaining("already")
          })
          yield* session.append({ kind: "user", text: "A" })
          const b = TurnId.make(randomUUID())
          yield* session.append({ kind: "turn-started", turnId: b })
          yield* session.append({ kind: "user", text: "B" })
          yield* session.append({ kind: "turn-ended", turnId: b, status: "completed" })
          yield* session.revertBefore(b)
          return { id, records: yield* session.records }
        }))
        const filename = join(root, `${saved.id}.jsonl${compression === "zstd" ? ".zstd" : ""}`)
        const valid = yield* fs.readFile(filename)
        const tail = compression === "zstd"
          ? Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd)
          : new TextEncoder().encode("[{\"kind\"")
        yield* fs.writeFile(filename, Buffer.concat([valid, tail]))
        yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const agents = yield* launched.registry.get(Agents)
          const llm = yield* launched.registry.get(Llm)
          const model = yield* LanguageModel.make({
            generateText: () => Effect.die("Expected a streaming request"),
            streamText: ({ prompt }) =>
              modelStream(Effect.sync(() => {
                expect(prompt.content).toMatchObject([
                  { role: "user", content: [{ text: "A" }, { text: "C" }] }
                ])
                expect(prompt.content).toHaveLength(1)
                return [{ type: "text-delta", id: "reply", delta: "Done" }]
              }))
          })
          yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
          const agent = yield* agents.create({ model: ref, sessionId: saved.id })
          expect(yield* agent.session.records).toEqual(saved.records)
          expect(yield* fs.readFile(filename)).toEqual(valid)
          expect(yield* agent.send("C")).toBe("Done")
        }))
        const damaged = yield* fs.readFile(filename)
        const index = damaged.length - 2
        damaged[index] = damaged[index]! ^ 1
        yield* fs.writeFile(filename, damaged)
        yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const manager = yield* launched.registry.get(SessionManager)
          expect(yield* manager.resume(saved.id).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })
          expect(yield* fs.readFile(filename)).toEqual(damaged)
        }))
      })).pipe(Effect.provide(layer))
    )
  })
}

test("resuming after process exit settles a pending tool call once", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("zstd")
      const id = yield* Effect.promise(async () => {
        const command = Bun.spawn([
          process.execPath,
          "-e",
          `
import { SessionManager, TurnId } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const { launched } = yield* boot(${JSON.stringify(profile)})
  const manager = yield* launched.registry.get(SessionManager)
  const session = yield* manager.create
  yield* session.append({ kind: "turn-started", turnId: TurnId.make(randomUUID()) })
  yield* session.append({ kind: "user", text: "Run the tool" })
  yield* session.append({ kind: "assistant", text: "", calls: [{ id: "call", name: "test-tool", input: null }] })
  yield* session.append({ kind: "tool-queued", id: "started", name: "test-tool", input: {} })
  yield* session.append({ kind: "tool-started", id: "started" })
  yield* session.append({ kind: "tool-queued", id: "queued", name: "test-tool", input: {} })
  yield* session.append({ kind: "tool-queued", id: "finished", name: "test-tool", input: {} })
  yield* session.append({ kind: "tool-started", id: "finished" })
  yield* session.append({ kind: "tool-result", id: "finished", name: "test-tool", result: { kind: "success", value: "done" } })
  console.log(session.id)
  process.exit(23)
})))
`
        ], { stdout: "pipe", stderr: "inherit" })
        const [code, output] = await Promise.all([command.exited, command.stdout.text()])
        expect(code).toBe(23)
        return output.trim()
      })
      const resume = Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const manager = yield* launched.registry.get(SessionManager)
        const session = yield* manager.resume(id)
        const agents = yield* launched.registry.get(Agents)
        const agent = yield* agents.create({ model: ref, sessionId: id })
        const { initial } = yield* attach(agent)
        const records = yield* session.records
        expect(initial).toMatchObject({
          recovery: "versioned",
          inbox: [],
          pendingTools: [],
          activeTurn: undefined,
          activeStep: undefined,
          position: { nextSeq: records.length }
        })
        expect(initial.history.at(-1)).toEqual({ kind: "turn-failed" })
        expect(initial.history).toEqual(yield* session.history)
        return records
      }))
      const records = yield* resume
      expect(records.slice(-5).map(({ data }) => data)).toMatchObject([
        { kind: "tool-result", id: "finished", result: { kind: "success", value: "done" } },
        { kind: "tool-result", id: "call", result: { kind: "failure", message: expect.stringContaining("unknown") } },
        {
          kind: "tool-result",
          id: "started",
          result: { kind: "failure", message: expect.stringContaining("unknown") }
        },
        { kind: "tool-result", id: "queued", result: { kind: "failure", message: "Tool call did not start" } },
        { kind: "turn-ended", status: "interrupted" }
      ])
      expect(yield* resume).toEqual(records)
    })).pipe(Effect.provide(layer))
  )
})

test("compaction survives reopening without its plugin and rollback restores original history", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("none")
      const saved = yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const session = yield* (yield* launched.registry.get(SessionManager)).create
        const turnId = TurnId.make(randomUUID())
        yield* session.append({ kind: "turn-started", turnId })
        yield* session.append({ kind: "user", text: "Historical question" })
        yield* session.append({ kind: "assistant", text: "Historical answer" })
        yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
        const state = yield* session.historyState
        const commit = session.commitCompaction
        if (commit === undefined) throw new Error("Missing native compaction commit")
        yield* commit({ sessionId: session.id, segmentId: state.currentSegmentId, nextSeq: state.nextSeq }, {
          version: 1,
          operationId: randomUUID(),
          coversThrough: 3,
          summary: "Historical result"
        })
        return { id: session.id, turnId, history: yield* session.contextHistory }
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const session = yield* (yield* launched.registry.get(SessionManager)).resume(saved.id)
        expect(yield* session.contextHistory).toEqual(saved.history)
        expect(yield* session.history).toHaveLength(2)
        yield* session.revertBefore(saved.turnId)
        expect(yield* session.contextHistory).toEqual([])
        expect(yield* session.records).toHaveLength(5)
      }))
      yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const session = yield* (yield* launched.registry.get(SessionManager)).resume(saved.id)
        expect(yield* session.contextHistory).toEqual([])
      }))
    })).pipe(Effect.provide(layer))
  )
})

test("a profile enables compaction for agent.send and the next process sends the restored summary", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("zstd", true)
      const run = (sessionId?: string) =>
        Effect.promise(async () => {
          const command = Bun.spawn([
            process.execPath,
            "-e",
            `
import { Agents, Llm, Model } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"

const resume = ${JSON.stringify(sessionId ?? null)}
const older = "Archived fact ".repeat(480)
const recent = "Keep this recent turn."
const trigger = "New detail ".repeat(240)
const followup = "Continue after restart."
const summary = "The archived fact was recorded."
const summaryMessage = "<history-summary>\\n" + summary + "\\n</history-summary>"
const usage = { inputTokens: {}, outputTokens: {} }

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const { launched } = yield* boot(${JSON.stringify(profile)})
  const llm = yield* launched.registry.get(Llm)
  let summaries = 0
  let requests = 0
  const ref = Model.make({ providerId: "test", id: "chat" })
  yield* llm.registerProvider(ref.providerId, (model) => LanguageModel.make({
    generateText: ({ prompt }) => Effect.sync(() => {
      assert.equal(model, "summary")
      assert.equal(resume, null)
      assert.ok(JSON.stringify(prompt).includes(older.trim()))
      summaries++
      return [
        { type: "text", text: summary },
        { type: "finish", reason: "stop", usage }
      ]
    }),
    streamText: ({ prompt }) => Stream.unwrap(Effect.sync(() => {
      assert.equal(model, "chat")
      requests++
      const inputs = prompt.content.flatMap((message) =>
        message.role === "user" ? message.content.filter((part) => part.type === "text").map((part) => part.text) : []
      )
      const last = inputs.at(-1)
      if (last === trigger) assert.deepEqual(inputs, [summaryMessage, recent, trigger])
      if (last === followup) assert.deepEqual(inputs, [summaryMessage, recent, trigger, followup])
      return Stream.make(
        { type: "text-delta", id: "reply", delta: "Acknowledged" },
        { type: "finish", reason: "stop", usage }
      )
    }))
  }))
  const agents = yield* launched.registry.get(Agents)
  const agent = yield* agents.create({
    model: ref,
    ...(resume === null ? {} : { sessionId: resume })
  })
  if (resume === null) {
    yield* agent.send(older)
    yield* agent.send(recent)
    assert.equal(yield* agent.send(trigger), "Acknowledged")
    assert.equal(requests, 3)
    assert.equal(summaries, 1)
  } else {
    assert.equal(agent.session.id, resume)
    assert.ok((yield* agent.session.history).some((event) => event.kind === "user" && event.text === older))
    assert.equal(yield* agent.send(followup), "Acknowledged")
    assert.equal(requests, 1)
    assert.equal(summaries, 0)
  }
  return agent.session.id
}))).then(console.log)
`
          ], { stdout: "pipe", stderr: "inherit" })
          const [code, output] = await Promise.all([command.exited, command.stdout.text()])
          expect(code).toBe(0)
          return output.trim()
        })
      const id = yield* run()
      expect(id).not.toBe("")
      expect(yield* run(id)).toBe(id)
    })).pipe(Effect.provide(layer))
  )
})

test("TOML pruning affects only the prompt while headless and reopened JSONL keep the original output", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("none", true, 128)
      const original = "Q".repeat(9250)
      const saved = yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const tools = yield* launched.registry.get(Tools)
        let executions = 0
        yield* tools.register({
          name: "sample",
          description: "Sample",
          inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
          run: () => Effect.sync(() => ++executions === 1 ? original : "latest")
        })
        const llm = yield* launched.registry.get(Llm)
        let requests = 0
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Summary should not run"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              if (++requests <= 2) return [{ type: "tool-call", name: "sample", id: `call-${requests}`, params: {} }]
              const text = JSON.stringify(prompt)
              expect(text).not.toContain(original)
              expect(text).toContain("omitted")
              expect(text).toContain("latest")
              return [{ type: "text-delta", id: "reply", delta: "Done" }]
            }))
        })
        const chat = Model.make({ providerId: "test", id: "chat" })
        yield* llm.registerProvider(chat.providerId, () => Effect.succeed(model))
        const agent = yield* (yield* launched.registry.get(Agents)).create({ model: chat })
        expect(yield* agent.send("Sample")).toBe("Done")
        expect(executions).toBe(2)
        const { initial } = yield* attach(agent)
        expect(JSON.stringify(initial.history)).toContain(original)
        return { id: SessionId.make(agent.session.id), history: yield* agent.session.history }
      }))
      const { launched } = yield* boot(profile)
      const session = yield* (yield* launched.registry.get(SessionManager)).resume(saved.id)
      expect(yield* session.history).toEqual(saved.history)
      expect(JSON.stringify(yield* session.contextHistory)).toContain(original)
      expect(JSON.stringify(yield* session.records)).not.toContain("omitted")
    })).pipe(Effect.provide(layer))
  )
})

test("step summaries validate original boundaries, replay without plugins and disappear on turn rollback", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("zstd")
      const saved = yield* Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const session = yield* (yield* launched.registry.get(SessionManager)).create
        const previous = TurnId.make(randomUUID())
        yield* session.append({ kind: "turn-started", turnId: previous })
        yield* session.append({ kind: "user", text: "Keep this turn" })
        yield* session.append({ kind: "assistant", text: "Earlier" })
        yield* session.append({ kind: "turn-ended", turnId: previous, status: "completed" })
        const before = yield* session.history
        const turnId = TurnId.make(randomUUID())
        yield* session.append({ kind: "turn-started", turnId })
        yield* session.append({ kind: "user", text: "Original task" })
        yield* session.append({
          kind: "context-batch",
          messages: [
            { kind: "context", source: "rules", text: "Constraints" },
            { kind: "context", source: "skills", text: "Skill", delivery: "once" }
          ]
        })
        yield* session.append({ kind: "assistant", text: "First", calls: [{ id: "a", name: "read", input: {} }] })
        yield* session.append({
          kind: "tool-result",
          id: "a",
          name: "read",
          result: { kind: "success", value: "detail" }
        })
        yield* session.append({ kind: "user", text: "Steering" })
        yield* session.append({ kind: "assistant", text: "Second" })
        const source = { sessionId: session.id, ...(yield* session.timeline!.snapshot).position }
        const entry = {
          version: 2 as const,
          operationId: randomUUID(),
          turnId,
          turnStartSeq: 4,
          step: 1,
          coversThrough: 8,
          priorThrough: null,
          summary: "First summary"
        }
        const commit = session.commitCompaction!
        for (
          const invalid of [
            { turnId: previous },
            { turnStartSeq: 0 },
            { coversThrough: 7 },
            { priorThrough: 2 },
            { step: 2, coversThrough: 10 },
            { step: 1, coversThrough: 10 }
          ]
        ) {
          expect(yield* Effect.flip(commit(source, { ...entry, ...invalid }))).toMatchObject({
            message: "Invalid intra-turn compaction boundary"
          })
        }
        yield* commit(source, entry)
        yield* commit(source, entry)
        yield* session.append({ kind: "assistant", text: "Third" })
        const next = { sessionId: session.id, ...(yield* session.timeline!.snapshot).position }
        expect(yield* Effect.flip(commit(next, { ...entry, operationId: randomUUID() }))).toMatchObject({
          message: "Invalid compaction coverage"
        })
        const second = { ...entry, operationId: randomUUID(), step: 2, coversThrough: 10, summary: "Cumulative" }
        expect(yield* Effect.flip(commit(source, second))).toMatchObject({ message: "Stale compaction snapshot" })
        yield* commit(next, second)
        yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
        const projected = yield* session.contextHistory
        expect(projected).toMatchObject([
          { kind: "user", text: "<history-summary>\nCumulative\n</history-summary>" },
          ...before,
          { text: "Original task" },
          { text: "Constraints" },
          { text: "Skill" },
          { text: "Steering" },
          { text: "Third" }
        ])
        expect(JSON.stringify((yield* session.timeline!.snapshot).history)).toContain("detail")
        return { id: session.id, turnId, projected, before, raw: yield* session.history }
      }))
      const { launched } = yield* boot(profile)
      const session = yield* (yield* launched.registry.get(SessionManager)).resume(saved.id)
      expect(yield* session.contextHistory).toEqual(saved.projected)
      expect(yield* session.history).toEqual(saved.raw)
      yield* session.revertBefore(saved.turnId)
      expect(yield* session.contextHistory).toEqual(saved.before)
    })).pipe(Effect.provide(layer))
  )
})
