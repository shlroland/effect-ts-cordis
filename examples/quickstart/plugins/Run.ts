import { memorySessionPersistencePlugin, plugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Console, Effect } from "effect"
import { Application, ApplicationLive } from "./Application.ts"
import { ModelLive } from "./Model.ts"
import { UppercaseLive } from "./Uppercase.ts"

const graph = ApplicationLive.pipe(
  Plugin.provide(Plugin.mergeAll(ModelLive, UppercaseLive)),
  Plugin.provide(Plugin.mergeAll(memorySessionPersistencePlugin(), plugin()))
)

const program = Effect.scoped(Effect.gen(function*() {
  const { registry } = yield* App.launch(graph)
  const { agent, toolName } = yield* registry.get(Application)
  const reply = yield* agent.send(`Call the ${toolName} tool with hello etsc. Reply with only the tool result.`)
  yield* Console.log("Agent:", reply)
  const history = yield* agent.session.history
  yield* Console.log("Session events:", history.map((event) => event.kind).join(", "))
}))

await Effect.runPromise(program.pipe(Effect.andThen(Console.log("Runtime closed."))))
