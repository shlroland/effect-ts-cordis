import { type AgentEvent, attach, type PendingApproval } from "@etsc/agent-headless"
import { Approval, Permission, permissionsPlugin } from "@etsc/agent-permissions"
import { AgentError, Agents, memorySessionPersistencePlugin, plugin as runtime } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Effect, Stream } from "effect"
import { printEvent, registerTask, type Render, task } from "./Task.ts"

type Decide = (request: PendingApproval) => Effect.Effect<"allow-once" | "reject">

const terminal = (event: AgentEvent) => event.kind === "turn-ended" || event.kind === "turn-error"

export const runLongLived = (render: Render, decide: Decide) =>
  Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(
      memorySessionPersistencePlugin(),
      runtime(),
      permissionsPlugin({ interactive: true })
    ))
    yield* app.registry.get(Permission)
    const approval = yield* app.registry.get(Approval)
    const model = yield* registerTask(app)
    const agents = yield* app.registry.get(Agents)
    const agent = yield* agents.create({ model })

    // The first window closes while the tool is waiting for a decision.
    const submission = yield* Effect.scoped(Effect.gen(function*() {
      const connection = yield* attach(agent, { approval })
      const submitted = yield* agent.submit(task)
      yield* connection.events.pipe(
        Stream.takeUntil((event) => event.kind === "approvals-changed" || terminal(event)),
        Stream.runForEach(render)
      )
      return submitted
    }))

    const live = yield* agents.get(agent.id)
    if (!live) return yield* new AgentError({ message: "Agent closed during reconnect" })

    const answer = yield* Effect.scoped(Effect.gen(function*() {
      const connection = yield* attach(live, { approval })
      const approvals = connection.approvals
      const request = approvals?.initial.find((item) =>
        item.turnId === connection.initial.activeTurn && item.tool === "sample_tests" && item.callId === "suite"
      )
      if (!approvals || !request) return yield* new AgentError({ message: "Expected a pending sample test" })
      const respond = Effect.gen(function*() {
        // An approval timeout or a decision in another window may settle the turn first.
        const decision = yield* Effect.raceFirst(decide(request), Effect.asVoid(submission.await))
        if (decision !== undefined) yield* approvals.respond(request.id, decision)
      })
      // This host submits one turn at a time. Keep rendering while the operator decides.
      const [reply] = yield* Effect.all([
        submission.await,
        Stream.runForEach(Stream.takeUntil(connection.events, terminal), render),
        respond
      ], { concurrency: "unbounded" })
      return reply
    }))

    const connection = yield* attach(live)
    const [followUp] = yield* Effect.all([
      live.send("What was the previous result?"),
      Stream.runForEach(Stream.takeUntil(connection.events, terminal), render)
    ], { concurrency: "unbounded" })
    return { answer, followUp }
  }))

if (import.meta.main) {
  const decision = process.argv.includes("--reject") ? "reject" : "allow-once"
  await Effect.runPromise(
    runLongLived(printEvent, (request) => Console.log("Reconnected", request.tool, decision).pipe(Effect.as(decision)))
  )
}
