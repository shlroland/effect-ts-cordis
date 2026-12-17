import {
  Agents,
  decodeSessionEvent,
  Llm,
  Model,
  type Session,
  type ToolCall,
  ToolError,
  type ToolEvents,
  Tools
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Cordis, Events } from "@etsc/core"
import { expect, test } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber, Queue, Result, Schema } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { join } from "node:path"
import { withMixedRuntimeProfile } from "../../examples/mixed-runtime/Profile.ts"
import { modelStream } from "./model-stream.ts"

const toolName = "approval_probe"
const selection = { model: Model.make({ providerId: "test", id: "test-model" }) }
const turnEvents = (session: Session) =>
  Effect.map(session.records, (records) =>
    records.flatMap(({ data }) => {
      const decoded = decodeSessionEvent(data)
      return Result.isSuccess(decoded) ? [decoded.success] : []
    }))

for (const host of ["native", "mixed"] as const) {
  test(`agent.send awaits approval for a ${host === "mixed" ? "DSH" : "native"} tool and settles rejection and cancellation`, () => {
    const verify = (profile: Parameters<typeof boot>[0]) =>
      Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        let executions = 0
        const runTool = () => {
          executions++
          return "executed"
        }
        if (host === "mixed") {
          const ctx = yield* Cordis.Context.from(launched)
          const probe = ctx.plugin({
            inject: ["tools"],
            apply(child) {
              const tools = child.get("tools")
              assert(tools instanceof Cordis.Service)
              const register: unknown = Reflect.get(tools, "register")
              assert(typeof register === "function")
              Reflect.apply(register, tools, [{
                name: toolName,
                description: "Count tool executions",
                parameters: { type: "object", properties: {}, additionalProperties: false },
                output: {
                  schema: { type: "string" },
                  render: (_input: unknown, value: string) => [{ type: "text", text: value }]
                },
                execute: async () => runTool()
              }])
            }
          })
          yield* Effect.promise(() => probe.await())
        } else {
          const tools = yield* launched.registry.get(Tools)
          yield* tools.register({
            name: toolName,
            description: "Count tool executions",
            inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
            run: () => Effect.sync(runTool)
          })
        }

        const approvals = yield* Queue.unbounded<{
          readonly call: ToolCall
          readonly decision: Deferred.Deferred<void, ToolError>
        }>()
        const events = Events.typed<ToolEvents>(launched.events)
        const interrupted = yield* Deferred.make<void>()
        yield* events.on(
          "etsc/tools/pre-execute",
          Effect.fnUntraced(function*(call) {
            const decision = yield* Deferred.make<void, ToolError>()
            yield* Queue.offer(approvals, { call, decision })
            yield* Deferred.await(decision).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
          })
        )

        const llm = yield* launched.registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected a streaming request"),
          streamText: ({ prompt }) =>
            modelStream(Effect.sync(() => {
              const last = prompt.content.at(-1)
              if (last?.role === "tool") return [{ type: "text-delta", id: "reply", delta: "Done." }]
              assert(last?.role === "user")
              const [text] = last.content
              assert(text?.type === "text")
              return [{ type: "tool-call", id: text.text, name: toolName, params: {} }]
            }))
        })
        yield* llm.registerProvider(selection.model.providerId, () => Effect.succeed(model))
        const agent = yield* (yield* launched.registry.get(Agents)).create(selection)

        for (const outcome of ["approved", "rejected", "cancelled"] as const) {
          const turn = yield* agent.send(outcome).pipe(Effect.forkChild)
          const { call, decision } = yield* Queue.take(approvals)
          const turnId = yield* agent.activeTurn
          assert(turnId)
          expect(call).toEqual({
            name: toolName,
            input: {},
            turn: { sessionId: agent.id, turnId, step: 1, callId: outcome }
          })
          const waiting = yield* turnEvents(agent.session)
          expect(waiting).toContainEqual({ kind: "tool-queued", id: outcome, name: toolName, input: {} })
          expect(waiting).not.toContainEqual({ kind: "tool-started", id: outcome })
          expect(executions).toBe(outcome === "approved" ? 0 : 1)

          if (outcome === "cancelled") {
            expect(yield* agent.cancelTurn(turnId)).toBe(true)
            const exit = yield* Fiber.await(turn)
            expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
            expect(yield* Deferred.isDone(interrupted)).toBe(true)
            yield* Deferred.succeed(decision, undefined)
          } else {
            if (outcome === "approved") yield* Deferred.succeed(decision, undefined)
            else yield* Deferred.fail(decision, new ToolError({ message: "Approval declined" }))
            expect(yield* Fiber.join(turn)).toBe("Done.")
          }
        }

        expect(executions).toBe(1)
        const recorded = yield* turnEvents(agent.session)
        expect(recorded.filter(({ kind }) => kind === "tool-started")).toEqual([
          { kind: "tool-started", id: "approved" }
        ])
        expect(recorded.filter(({ kind }) => kind === "tool-result")).toEqual([
          { kind: "tool-result", id: "approved", name: toolName, result: { kind: "success", value: "executed" } },
          {
            kind: "tool-result",
            id: "rejected",
            name: toolName,
            result: { kind: "failure", message: "Approval declined" }
          },
          {
            kind: "tool-result",
            id: "cancelled",
            name: toolName,
            result: { kind: "failure", message: "Tool call did not start" }
          }
        ])
      })))
    return host === "native"
      ? verify({ profileDir: join(import.meta.dir, "profile") })
      : withMixedRuntimeProfile("toml", verify)
  })
}
