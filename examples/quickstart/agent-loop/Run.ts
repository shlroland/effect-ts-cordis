import {
  type AgentLoopEvents,
  Agents,
  memorySessionPersistencePlugin,
  plugin,
  type ToolEvents
} from "@etsc/agent-runtime"
import { App, Events, Plugin } from "@etsc/core"
import { Console, Effect } from "effect"
import { Model, ModelLive } from "../plugins/Model.ts"
import { UppercaseLive } from "../plugins/Uppercase.ts"

const graph = Plugin.mergeAll(ModelLive, UppercaseLive).pipe(
  Plugin.provide(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
)

const program = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(graph)
  const agents = yield* app.registry.get(Agents)
  const selection = yield* app.registry.get(Model)
  const maxSteps = process.argv.includes("--one-step") ? 1 : 4
  const agent = yield* agents.create({ ...selection, maxSteps })

  const events = Events.typed<AgentLoopEvents & ToolEvents>(app.events)
  let step = 0
  yield* events.on("etsc/agent/pre-step", ({ request }) => Console.log("Step", ++step, request.model.id))
  yield* events.on("etsc/tools/pre-execute", ({ name, turn }) => Console.log("Before tool:", name, turn?.callId))

  const exit = yield* Effect.exit(agent.send(
    "Call the uppercase tool once with hello etsc. Reply with only the tool result."
  ))
  const history = yield* agent.session.history
  yield* Console.log("History:", history.map((event) => event.kind).join(", "))
  for (const event of history) {
    if (event.kind === "tool-result") yield* Console.log("Result:", event.id, event.result.kind)
  }
  const reply = yield* exit
  yield* Console.log("Reply:", reply)
}))

await Effect.runPromise(program)
