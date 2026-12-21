import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from "@deepseek-ai/dsh-llm"
import { SessionId } from "@deepseek-ai/dsh-session"
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection"
import { SessionStore } from "@deepseek-ai/dsh-session-store"
import { AgentLoop, Llm, Model, SessionManager, Tools, TurnId } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Plugin } from "@etsc/bun-plugin/auto"
import { Cordis, Instance } from "@etsc/core"
import * as Uuid from "@etsc/shared/Uuid"
import { Effect, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { z } from "zod"
import { withMixedRuntimeProfile } from "./Profile.ts"
import { prepareSession } from "./runtime/Sessions.ts"

const DshSessions = Plugin.service("sessions")<SessionStore>()
const SessionProjections = Plugin.service("sessionProjections")<SessionProjectionRegistry>()

export function verifyMixedRuntime(format: "toml" | "dsh") {
  return withMixedRuntimeProfile(format, (profile, paths) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot(profile)
      const tools = yield* launched.registry.get(Tools)
      assert.deepEqual((yield* tools.list).map(({ name }) => name).sort(), ["load_workspace_dependencies", "uppercase"])
      assert.deepEqual(yield* tools.execute("load_workspace_dependencies", {}), paths)
      assert.equal(yield* tools.execute("uppercase", { text: "hello" }), "HELLO")

      const native = yield* launched.registry.get(SessionManager)
      const dsh = yield* launched.registry.get(DshSessions)
      const projections = yield* launched.registry.get(SessionProjections)
      const projection = yield* Effect.promise(() =>
        projections.register({
          key: "mixed-runtime-user-count",
          stateSchema: z.number(),
          init: () => 0,
          apply: (count, event) => event.type === "user/message" ? count + 1 : count,
          stateVersion: 1
        })
      )
      const session = yield* native.create
      const dshSession = dsh.get(SessionId(session.id))
      assert(dshSession)
      yield* session.append({ kind: "user", text: "from Effect" })
      dshSession.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text: "from DSH" }],
          source: { kind: "user" }
        }),
        { surfaceOp: "append" }
      )
      yield* session.append({ kind: "assistant", text: "from the native handler" })
      assert.deepEqual(yield* session.history, [
        { kind: "user", text: "from Effect" },
        { kind: "user", text: "from DSH" },
        { kind: "assistant", text: "from the native handler" }
      ])
      assert.deepEqual(yield* session.records, dshSession.snapshotEvents())
      assert.equal(projection.stateOf(dshSession), 2)

      const ctx = yield* Cordis.Context.from(launched)
      const cordisSessions = ctx.get("sessions")
      assert(cordisSessions instanceof SessionStore)
      let cordisId: string | undefined
      const cordisPlugin = ctx.plugin({
        inject: ["sessions", "sessionProjections"],
        apply(child) {
          const store = child.get("sessions")
          const registry = child.get("sessionProjections")
          assert(store instanceof SessionStore)
          assert(registry instanceof SessionProjectionRegistry)
          assert.equal(registry.stateOf(dshSession, "mixed-runtime-user-count"), 2)
          const session = prepareSession(store)
          child.effect(() => store.enter(session))
          store.announce(session)
          cordisId = session.id
        }
      })
      yield* Effect.promise(() => cordisPlugin.await())
      assert(cordisId)
      assert.equal((yield* native.get(cordisId))?.id, cordisId)
      assert.deepEqual((yield* native.list).map(({ id }) => id), [session.id, cordisId])
      yield* Effect.promise(() => cordisPlugin.dispose())
      assert.equal(yield* native.get(cordisId), undefined)

      const keeper = dshSession.deriveMessages()
      const forkBefore = session.forkBefore
      assert(forkBefore)
      const { seq: turnStart } = dshSession.append("turn/start", { turn: 1 })
      yield* session.append({ kind: "user", text: "Replace this turn" })
      const callId = ToolCallId("discarded-tool")
      dshSession.append(
        "assistant/message",
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: "tool-call", id: callId, name: "uppercase", arguments: "{}" }],
            source: { provider: "example", model: "example" }
          }),
          stream: []
        },
        { surfaceOp: "append" }
      )
      dshSession.append(
        "tool/result",
        {
          turn: 1,
          step: 1,
          message: createToolResultMessage({ callId, content: [{ type: "text", text: "OLD" }], isError: false })
        },
        { surfaceOp: "append" }
      )
      assert.equal((yield* forkBefore(turnStart).pipe(Effect.flip))._tag, "SessionError")
      dshSession.append("turn/end", { turn: 1, reason: { kind: "completed" } })
      assert.equal((yield* forkBefore(turnStart + 1).pipe(Effect.flip))._tag, "SessionError")
      assert.equal(dsh.list().length, 1)

      const original = dshSession.snapshotEvents()
      const continuation = yield* forkBefore(turnStart)
      assert.notEqual(continuation.id, session.id)
      assert.equal(yield* native.get(continuation.id), continuation)
      const dshContinuation = dsh.get(SessionId(continuation.id))
      assert(dshContinuation)
      assert.equal(dshContinuation.inheritedEventCount, turnStart)
      assert.deepEqual(dshContinuation.deriveMessages(), keeper)
      assert.equal(projection.stateOf(dshContinuation), 2)
      assert.deepEqual(yield* continuation.records, dshContinuation.snapshotEvents())

      const loop = yield* launched.registry.get(AgentLoop)
      const llm = yield* launched.registry.get(Llm)
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          Stream.unwrap(Effect.sync(() => {
            const conversation = prompt.content.flatMap(({ role, content }) =>
              role === "system" ? [] : [[role, content.map((part) => part.type === "text" ? part.text : part.type)]]
            )
            assert.deepEqual(conversation, [
              ["user", ["from Effect", "from DSH"]],
              ["assistant", ["from the native handler"]],
              ["user", ["New input"]]
            ])
            return Stream.make({ type: "text-delta", id: "reply", delta: "New reply" })
          }))
      })
      const ref = Model.make({ providerId: "example", id: "example" })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
      assert.equal(
        yield* loop.runTurn({ model: ref, session: continuation, text: "New input" }),
        "New reply"
      )
      assert.deepEqual(yield* session.records, original)
      assert.deepEqual(dshSession.snapshotEvents(), original)

      const first = yield* native.create
      const firstId = TurnId.make(yield* Uuid.v4)
      yield* first.append({ kind: "turn-started", turnId: firstId })
      yield* first.append({ kind: "user", text: "Start over" })
      yield* first.append({ kind: "turn-ended", turnId: firstId, status: "interrupted" })
      assert(first.forkBefore)
      assert.equal((yield* first.turns.withPermit(first.forkBefore(0)).pipe(Effect.flip))._tag, "SessionError")
      const restarted = yield* first.forkBefore(0)
      assert.deepEqual(yield* restarted.history, [])
      assert.deepEqual(dsh.get(SessionId(restarted.id))?.deriveMessages(), [])

      const child = (yield* launched.root.children).find(({ name }) => name === "workspace-dependencies")
      assert(child)
      yield* Instance.dispose(child)
      assert.deepEqual((yield* tools.list).map(({ name }) => name), ["uppercase"])
      assert.equal(yield* tools.execute("uppercase", { text: "still mounted" }), "STILL MOUNTED")
    }))))
}

if (import.meta.main) {
  for (const format of ["toml", "dsh"] as const) {
    await verifyMixedRuntime(format)
    process.stdout.write(`${format} shared tools, session log and fork verified\n`)
  }
}
