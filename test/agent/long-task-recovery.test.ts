import { attach, snapshot } from "@etsc/agent-headless"
import { AgentEvents, compactionRecord, type Session } from "@etsc/agent-runtime"
import { layer } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { AiError, LanguageModel } from "effect/ai"
import { offline } from "../../examples/long-task/Offline.ts"
import { fixture, openTask, steering, task } from "../../examples/long-task/Task.ts"

const commits = (session: Session) =>
  session.currentRecords.pipe(
    Effect.map((records) => records.filter((r) => r.type === compactionRecord).length)
  )

for (const stop of ["after edit", "during summary", "after summary"] as const) {
  test(`Headless resumes the project ${stop} without a second edit`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const project = yield* fixture()
        const saved = yield* Effect.scoped(Effect.gen(function*() {
          const paused = yield* Deferred.make<void>()
          const pause = Deferred.succeed(paused, undefined).pipe(Effect.andThen(Effect.never))
          const model = offline()
          const provider = () =>
            LanguageModel.make({
              ...model.responses,
              generateText: (request) => stop === "during summary" ? pause : model.responses.generateText(request)
            })
          const { agent, app } = yield* openTask(project, provider, { mode: "compact" })
          const connection = yield* attach(agent)
          expect(connection.initial.history).toHaveLength(0)
          const events = yield* connection.events.pipe(
            Stream.takeUntil((event) => event.kind === "turn-ended"),
            Stream.runCollect,
            Effect.forkChild
          )
          yield* app.events.on(
            AgentEvents.PreStep,
            Effect.fnUntraced(function*() {
              if (stop === "after edit" && project.actions.at(-1) === "edit") return yield* pause
              if (stop === "after summary" && (yield* commits(agent.session)) > 0) return yield* pause
            })
          )
          yield* agent.submit(task)
          yield* Deferred.await(paused).pipe(Effect.timeout(3000))
          const turnId = yield* agent.activeTurn
          expect(turnId).toBeDefined()
          expect(yield* agent.cancelTurn(turnId!)).toBe(true)
          const seen = yield* Fiber.join(events)
          expect(seen.at(-1)).toMatchObject({ kind: "turn-ended", status: "interrupted" })
          expect(seen.filter((e) => e.kind === "tool-result" && e.name === "edit")).toHaveLength(1)
          const state = yield* snapshot(agent)
          expect(state.pendingTools).toEqual([])
          expect(yield* commits(agent.session)).toBe(stop === "after summary" ? 1 : 0)
          return { id: agent.id, state, turnId: turnId!, projection: yield* agent.session.contextHistory }
        }))
        const model = offline()
        const { agent } = yield* openTask(project, model.provider, { mode: "compact", sessionId: saved.id })
        const { initial, events } = yield* attach(agent)
        expect(initial.history).toEqual(saved.state.history)
        expect(initial.position).toEqual(saved.state.position)
        expect(initial.activeStep).toBeUndefined()
        expect(yield* agent.session.contextHistory).toEqual(saved.projection)
        const next = "继续检查并报告，不重复修改。"
        const reply = yield* agent.send(next)
        const first = JSON.stringify(model.prompts[0])
        expect(first.split(next)).toHaveLength(2)
        expect(first.split("REVIEW")).toHaveLength(2)
        expect(first).toContain("config updated")
        expect((yield* project.grade(reply)).success).toBe(true)
        expect((yield* agent.session.history).filter((e) => e.kind === "user" && e.text === steering)).toHaveLength(1)
        const resumed = yield* events.pipe(
          Stream.filter((e) => e.kind === "turn-started"),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption)
        )
        yield* agent.session.revertBefore(resumed.turnId)
        expect(yield* agent.session.contextHistory).toEqual(saved.projection)
        yield* agent.session.revertBefore(saved.turnId)
        expect(yield* agent.session.contextHistory).toEqual([])
        expect(yield* commits(agent.session)).toBe(0)
        expect((yield* project.grade(reply)).checks.files).toBe(true)
      })).pipe(Effect.provide(layer))
    )
  })
}

const overflow = new AiError.AiError({
  module: "test",
  method: "streamText",
  reason: new AiError.InvalidRequestError({
    metadata: { test: { errorCode: "context_length_exceeded" } }
  })
})

for (const fault of ["before output", "again", "after text", "after call"] as const) {
  test(`long task overflow ${fault} respects the single safe retry`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const project = yield* fixture()
        const model = offline()
        const attempts: Array<string> = []
        const provider = () =>
          LanguageModel.make({
            ...model.responses,
            streamText: (request) => {
              if (project.actions.at(-1) !== "edit") return model.responses.streamText(request)
              attempts.push(JSON.stringify(request.prompt))
              switch (fault) {
                case "before output":
                  return attempts.length === 1 ? Stream.fail(overflow) : model.responses.streamText(request)
                case "again":
                  return Stream.fail(overflow)
                case "after text":
                  return Stream.make({ type: "text-delta", id: "a", delta: "partial" } as const).pipe(
                    Stream.concat(Stream.fail(overflow))
                  )
                case "after call":
                  return Stream.make({ type: "tool-call", id: "probe", name: "check", params: {} } as const).pipe(
                    Stream.concat(Stream.fail(overflow))
                  )
              }
            }
          })
        const { agent } = yield* openTask(project, provider, { mode: "compact" })
        if (fault === "before output") {
          const reply = yield* agent.send(task)
          expect((yield* project.grade(reply)).success).toBe(true)
        } else {
          expect(yield* Effect.flip(agent.send(task))).toMatchObject({ reason: "context-overflow" })
        }
        expect(attempts).toHaveLength(fault.startsWith("after") ? 1 : 2)
        if (attempts.length === 2) expect(attempts[1]!.length).toBeLessThan(attempts[0]!.length)
        expect(project.actions.filter((action) => action === "edit")).toHaveLength(1)
        const state = yield* snapshot(agent)
        expect(state.pendingTools).toEqual([])
        expect(state.history.filter((e) => e.kind === "user" && e.text === steering)).toHaveLength(1)
        if (fault === "after call") {
          expect(state.history.filter((e) => e.kind === "tool-result" && e.id === "probe")).toHaveLength(1)
        }
      })).pipe(Effect.provide(layer))
    )
  })
}

test("reported log costs leave room for more than one step after each intra-turn summary", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const project = yield* fixture()
      const model = offline()
      const cuts: Array<number> = []
      const inputs: Array<number> = []
      const provider = () =>
        LanguageModel.make({
          generateText: (request) => {
            cuts.push(inputs.length)
            return model.responses.generateText(request)
          },
          streamText: (request) => {
            // C5 observed about 1,206 input tokens per log, including its tool call.
            const logs = request.prompt.content.filter((message) =>
              message.role === "tool" &&
              message.content.some((part) =>
                part.type === "tool-result" && typeof part.result === "string" && part.result.includes("inspected=")
              )
            ).length
            const total = 532 + logs * 1206
            inputs.push(total)
            return model.responses.streamText(request).pipe(
              Stream.map((part) =>
                part.type === "finish" ? { ...part, usage: { inputTokens: { total }, outputTokens: {} } } : part
              )
            )
          }
        })
      const { agent } = yield* openTask(project, provider, { mode: "compact" })
      const reply = yield* agent.send(task)
      expect((yield* project.grade(reply)).success).toBe(true)
      expect(cuts.length).toBeGreaterThan(0)
      for (let i = 1; i < cuts.length; i++) expect(cuts[i]! - cuts[i - 1]!).toBeGreaterThan(1)
      for (const cut of cuts) expect(inputs[cut]!).toBeLessThan(13516 * 0.9)
    })).pipe(Effect.provide(layer))
  )
})
