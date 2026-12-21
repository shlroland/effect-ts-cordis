import { AgentLoop, Llm, Model, SessionManager, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Cordis, Instance } from "@etsc/core"
import { test } from "bun:test"
import { Effect, Exit, Schema, Scope } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { withMixedRuntimeProfile } from "../../examples/mixed-runtime/Profile.ts"
import { verifyMixedRuntime } from "../../examples/mixed-runtime/Run.ts"
import { modelStream } from "./model-stream.ts"

test("TOML mounts DSH and Effect plugins over shared tools and sessions", () => verifyMixedRuntime("toml"))
test("DSH YAML and its profile patch mount plugins over shared tools and sessions", () => verifyMixedRuntime("dsh"))

test("unloading the DSH session data provider withdraws the mixed manager and its sessions", () =>
  withMixedRuntimeProfile("toml", (profile) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot(profile)
      const manager = yield* launched.registry.get(SessionManager)
      const session = yield* manager.create
      assert.equal(yield* manager.get(session.id), session)

      const provider = (yield* launched.root.children).find((child) => child.name === "session-data")
      assert(provider)
      yield* Instance.dispose(provider)
      assert.equal((yield* Effect.flip(launched.registry.get(SessionManager)))._tag, "ServiceNotFound")
      assert.equal(yield* manager.get(session.id), undefined)
    })))))

test("the DSH pipeline cannot dispatch a replacement registered after a native step admits the call", () =>
  withMixedRuntimeProfile("toml", (profile) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot(profile)
      const ctx = yield* Cordis.Context.from(launched)
      const loop = yield* launched.registry.get(AgentLoop)
      const tools = yield* launched.registry.get(Tools)
      const llm = yield* launched.registry.get(Llm)
      const session = yield* (yield* launched.registry.get(SessionManager)).create
      const original = yield* Scope.fork(yield* Effect.scope)
      const run = Effect.runPromiseWith(yield* Effect.context<Scope.Scope>())
      const executions: Array<string> = []
      const register = (version: string) =>
        tools.register({
          name: "echo",
          description: "Echo text",
          inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ text: Schema.String })),
          run: ({ text }) =>
            Effect.sync(() => {
              executions.push(`${version}: ${text}`)
              return text
            })
        })
      yield* register("original").pipe(Scope.provide(original))
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ctx.once("tools/execute", async (_call: unknown, next: () => unknown) => {
            await run(Scope.close(original, Exit.void).pipe(Effect.andThen(register("replacement"))))
            return next()
          })
        ),
        (off) => Effect.sync(off)
      )

      let requests = 0
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          modelStream(Effect.sync(() => {
            requests++
            if (requests === 1) return [{ type: "tool-call", id: "old", name: "echo", params: { text: "old" } }]
            if (requests === 2) {
              const last = prompt.content.at(-1)
              assert(last?.role === "tool")
              const [result] = last.content
              assert(result?.type === "tool-result")
              assert.equal(result.id, "old")
              assert.equal(result.isFailure, true)
              return [{ type: "tool-call", id: "new", name: "echo", params: { text: "new" } }]
            }
            return [{ type: "text-delta", id: "reply", delta: "Done." }]
          }))
      })
      const ref = Model.make({ providerId: "test", id: "test-model" })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
      assert.equal(yield* loop.runTurn({ model: ref, session, text: "Use echo." }), "Done.")
      assert.deepEqual(executions, ["replacement: new"])
      const results = (yield* session.history).filter((event) => event.kind === "tool-result")
      assert.deepEqual(results.map(({ id, result }) => [id, result.kind]), [["old", "failure"], ["new", "success"]])
    })))))
