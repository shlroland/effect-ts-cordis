import { App, Instance, Plugin, Registry } from "@etsc/core"
import { Cause, Context, Effect, Option, Stream } from "effect"
import { check } from "./check.ts"

const Host = Context.Service<{ prefix: string }>("audit/host")
const graph = Plugin.gen(function*() {
  yield* Host
})
const use = Effect.gen(function*() {
  const root = yield* Instance.use(graph)
  const child = (yield* root.children)[0]!
  const state = Option.getOrThrow(
    yield* child.states.pipe(Stream.filter((s) => s.status === "Failed" || s.status === "Active"), Stream.runHead)
  )
  yield* Instance.dispose(root)
  return Option.match(state.failure, { onNone: () => state.status, onSome: (c) => Cause.pretty(c).split("\n")[0] })
}).pipe(Effect.provide(Registry.layer))

// A direct launch must retain the host requirement.
const direct = Effect.scoped(App.launch(graph))
type DirectRequirements = Effect.Services<typeof direct>
const retainsHost: [DirectRequirements] extends [never] ? false : true = true
void retainsHost

// These two assignments also lack Host but pass tsc on a3427c2.
const dynamic: Effect.Effect<unknown, unknown> = use
const rebuilt: Effect.Effect<App.Launched, App.ChildFailed | App.LaunchTimeout> = Effect.scoped(
  App.launch(Plugin.makeGraph(graph.nodes))
)
check("T1", "compile error", await Effect.runPromise(dynamic))
check("T2", "compile error", (await Effect.runPromise(Effect.flip(rebuilt)))._tag)
check("control", "Active", await Effect.runPromise(use.pipe(Effect.provideService(Host, { prefix: "ok" }))))
