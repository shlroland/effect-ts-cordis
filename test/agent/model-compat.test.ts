import {
  AgentEvents,
  Agents,
  compactionRecord,
  Llm,
  Model,
  type ModelStep,
  plugin as runtime,
  Provider,
  requestPrefix,
  SessionManager,
  Tools
} from "@etsc/agent-runtime"
import { contextCompactionWithMeter } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { layer } from "@etsc/loader"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Schema, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"

// Written by the flat provider/model/effort API at 717bbfa. Keep the original digests.
const sessionId = "e639cb15-7774-44d0-bc75-e3eaa08d2602"
const originalModel = Model.make({ providerId: "company", id: "internal/chat", reasoningEffort: "high" })
const summary = Model.make({ providerId: "archive", id: "brief" })
const storage = (root: string) => jsonlSessionPersistencePlugin({ root, compression: "none" })

const replay = Effect.fnUntraced(function*(root: string, contextWindow: number, model: Model.Ref = originalModel) {
  const fs = yield* FileSystem.FileSystem
  const original = yield* fs.readFileString(join(import.meta.dir, "fixtures/model-717bbfa.jsonl"))
  const path = join(root, sessionId + ".jsonl")
  yield* fs.writeFileString(path, original)
  const { registry, events } = yield* App.launch(Plugin.mergeAll(
    storage(root),
    runtime({ config: { systemPrompt: "Keep ticket IDs." } }),
    tokenMeterPlugin(),
    contextCompactionWithMeter({
      provider: summary.providerId,
      model: summary.id,
      summaryWindow: 4096,
      summaryOutputReserve: 256,
      keepRecentTurns: 1,
      automatic: { contextWindow, outputReserve: 128 }
    })
  ))
  const llm = yield* registry.get(Llm)
  const meter = yield* registry.get(TokenMeter)
  const tools = yield* registry.get(Tools)
  yield* tools.register({
    name: "lookup",
    description: "Look up a ticket",
    inputSchema: Schema.toStandardSchemaV1(Schema.String),
    jsonSchema: { type: "string" },
    run: () => Effect.die("Unexpected tool execution")
  })
  const calls: Array<string> = []
  yield* llm.registerProvider(summary.providerId, (id, options) =>
    LanguageModel.make({
      streamText: () => Stream.die("Expected non-streaming summary"),
      generateText: ({ prompt, tools }) =>
        Effect.sync(() => {
          calls.push("summary")
          expect(id).toBe(summary.id)
          expect(options).toBeUndefined()
          expect(tools).toHaveLength(0)
          const input = JSON.stringify(prompt)
          expect(input).toContain("unused imports")
          expect(input).not.toContain("What comes next?")
          expect(input).not.toContain("inputTokens")
          return [
            { type: "text", text: "Ticket ETSC-71" },
            { type: "finish", reason: "stop", usage: { inputTokens: {}, outputTokens: {} } }
          ]
        })
    }))
  yield* llm.registerProvider(model.providerId, (id, options) =>
    LanguageModel.make({
      generateText: () => Effect.die("Expected streaming chat"),
      streamText: ({ prompt, tools }) => {
        calls.push("chat")
        expect(id).toBe(model.id)
        expect(options?.reasoningEffort).toBe("high")
        expect(tools.map((tool) => tool.name)).toEqual(["lookup"])
        expect(JSON.stringify(prompt)).not.toContain("inputTokens")
        return Stream.make(
          { type: "text-delta", id: "reply", delta: "Review ETSC-71." },
          { type: "finish", reason: "stop", usage: { inputTokens: { total: 111 }, outputTokens: {} } }
        )
      }
    }))
  const steps: Array<ModelStep> = []
  yield* events.on(AgentEvents.PreStep, (step) =>
    Effect.sync(() => {
      steps.push(step)
    }))
  const agent = yield* (yield* registry.get(Agents)).create({ sessionId, model })
  expect(yield* agent.send("Continue")).toBe("Review ETSC-71.")
  expect((yield* fs.readFileString(path)).slice(0, original.length)).toBe(original)
  expect(steps).toHaveLength(1)
  const [step] = steps
  if (!step?.previousUsage) throw new Error("Missing usage from the pre-migration session")
  const { request, previousUsage } = step
  expect(request.model).toEqual(model)
  const history = yield* agent.session.history
  return { agent, calls, history, meter, request, previousUsage }
})

test("the pre-migration JSONL reuses both original fingerprints and counts cached input once", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const { calls, history, meter, request, previousUsage } = yield* replay(root, 4096)
      expect(calls).toEqual(["chat"])
      for (const index of [1, 3]) {
        const event = history[index]
        if (event?.kind !== "assistant" || !event.usage) throw new Error("Missing legacy assistant")
        const { messageCount, digest } = event.usage
        expect(yield* requestPrefix(request, messageCount)).toEqual({ messageCount, digest })
      }
      expect(yield* meter.measure(request, previousUsage)).toEqual({
        source: "hybrid",
        measured: 900,
        estimated: 12,
        total: 912
      })
      expect(history.at(-1)).toMatchObject({
        kind: "assistant",
        usage: {
          messageCount: 6,
          digest: "6ee21e84dd4c688c3b93dbf428ddbffaf4333135aad38d50231311dca904d8ba",
          inputTokens: { total: 111 }
        }
      })
      const lowerEffort = { ...request, model: { ...originalModel, reasoningEffort: "low" } }
      expect(yield* meter.measure(lowerEffort, previousUsage)).toEqual(yield* meter.measure(lowerEffort))
    })).pipe(Effect.provide(layer))
  ))

test("resuming JSONL with a different model or route estimates the full input without triggering compaction", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const controlRoot = yield* fs.makeTempDirectoryScoped()
      const original = yield* replay(controlRoot, 4096)
      const full = yield* original.meter.measure(original.request)
      expect(full).toEqual({ source: "estimated", measured: 0, estimated: 99, total: 99 })
      for (
        const model of [
          { ...originalModel, id: Model.Id.make("internal/other") },
          { ...originalModel, providerId: Provider.Id.make("another") }
        ]
      ) {
        // The original selection triggers a summary at 1000, but the full estimate fits.
        for (const contextWindow of [4096, 1000]) {
          const root = yield* fs.makeTempDirectoryScoped()
          const { calls, history, meter, request, previousUsage } = yield* replay(root, contextWindow, model)
          expect(calls).toEqual(["chat"])
          expect(request).toEqual({ ...original.request, model })
          expect(previousUsage).toEqual(original.previousUsage)
          const prefix = yield* requestPrefix(request, previousUsage.usage.messageCount)
          const current = yield* requestPrefix(request)
          if (!prefix || !current) throw new Error("Missing request fingerprint")
          expect(prefix.digest).not.toBe(previousUsage.usage.digest)
          expect(yield* meter.measure(request, previousUsage)).toEqual(full)
          expect(history.at(-1)).toMatchObject({
            kind: "assistant",
            usage: { ...current, inputTokens: { total: 111 } }
          })
        }
      }
    })).pipe(Effect.provide(layer))
  ))

test("restored usage triggers a separate summary model and the rewritten prompt survives reopening", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
      const projected = yield* Effect.scoped(Effect.gen(function*() {
        const { agent, calls, history, meter, request, previousUsage } = yield* replay(root, 1000)
        expect(calls).toEqual(["summary", "chat"])
        expect(yield* meter.measure(request, previousUsage)).toEqual({
          source: "estimated",
          measured: 0,
          estimated: 58,
          total: 58
        })
        expect(history.at(-1)).toMatchObject({
          kind: "assistant",
          usage: {
            messageCount: 4,
            digest: "e3b78335c2b80c71adfda712ca32b66d47031583dc25ccadf4ba19151e66666f",
            inputTokens: { total: 111 }
          }
        })
        const commits = (yield* agent.session.records).filter((record) => record.type === compactionRecord)
        expect(commits.map((record) => record.data)).toMatchObject([{
          version: 1,
          coversThrough: 3,
          summary: "Ticket ETSC-71"
        }])
        const text = JSON.stringify(request.prompt)
        expect(text).toContain("<history-summary>")
        expect(text).not.toContain("unused imports")
        expect(text).toContain("What comes next?")
        expect(text).toContain("Continue")
        return yield* agent.session.contextHistory
      }))
      const { registry } = yield* App.launch(Plugin.mergeAll(storage(root), runtime()))
      const restored = yield* (yield* registry.get(SessionManager)).resume(sessionId)
      expect(yield* restored.contextHistory).toEqual(projected)
    })).pipe(Effect.provide(layer))
  ))
