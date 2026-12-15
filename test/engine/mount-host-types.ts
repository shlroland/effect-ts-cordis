import { Context, Effect, type Scope } from "effect"
import * as Instance from "../../packages/core/src/engine/Instance.ts"
import * as Plugin from "../../packages/core/src/engine/Plugin.ts"
import * as Registry from "../../packages/core/src/engine/Registry.ts"
import * as App from "../../packages/core/src/runtime/App.ts"

class Host extends Context.Service<Host, { value: string }>()("test/host") {}
const db = Plugin.service("db")<string>()
const graph = Plugin.gen(function*() {
  yield* db
  yield* Instance.Current
  yield* Effect.scope
  return (yield* Host).value
}).pipe(Plugin.requires(db))

type Equal<A, B> = 0 extends (1 & A) ? false : [A] extends [B] ? [B] extends [A] ? true : false : false
const dynamic = Instance.use(graph)
true satisfies Equal<Effect.Services<typeof dynamic>, Host | Registry.Registry>
const withoutHost = dynamic.pipe(Effect.provide(Registry.layer))
true satisfies Equal<Effect.Services<typeof withoutHost>, Host>
const provided = withoutHost.pipe(Effect.provideService(Host, { value: "ok" }))
true satisfies Equal<Effect.Services<typeof provided>, never>

const rebuilt = Plugin.makeGraph(graph.nodes)
const launched = App.launch(rebuilt)
true satisfies Equal<Effect.Services<typeof launched>, Host | Scope.Scope>
true satisfies Equal<typeof graph, typeof rebuilt>

const raw = Plugin.makeGraph([{ requirements: [], provides: [], effect: Effect.service(Host) }])
const rawLaunch = App.launch(raw)
true satisfies Equal<Effect.Services<typeof rawLaunch>, Host | Scope.Scope>

const unlisted = Plugin.gen(function*() {
  yield* db
})
const unchecked = Instance.use(Plugin.makeGraph(unlisted.nodes))
true satisfies Equal<Effect.Services<typeof unchecked>, Plugin.PluginId<"db"> | Registry.Registry>

const listed = { requirements: [db], provides: [], effect: Effect.service(db) }
const listedMount = Instance.use(Plugin.makeGraph([listed]))
true satisfies Equal<Effect.Services<typeof listedMount>, Registry.Registry>
const separate = Plugin.makeGraph([listed, { requirements: [], provides: [], effect: Effect.service(db) }])
const separateLaunch = App.launch(separate)
true satisfies Equal<Effect.Services<typeof separateLaunch>, Scope.Scope | Plugin.PluginId<"db">>
const copied = App.launch(Plugin.makeGraph([...graph.nodes]))
true satisfies Equal<Effect.Services<typeof copied>, Host | Scope.Scope>

const withProvider = graph.pipe(Plugin.provide(Plugin.effect(db, function*() {
  return (yield* Host).value
})))
const rebuiltProvider = Plugin.makeGraph(withProvider.nodes)
true satisfies Equal<typeof rebuiltProvider, typeof withProvider>

const removedWait = Plugin.makeGraph(graph.nodes.map((node) => ({ ...node, requirements: [] })))
const removedLaunch = App.launch(removedWait)
true satisfies Equal<Effect.Services<typeof removedLaunch>, Host | Scope.Scope | Plugin.PluginId<"db">>
const keptWait = Plugin.makeGraph(graph.nodes.map((node) => ({ ...node, requirements: [db] })))
const keptLaunch = App.launch(keptWait)
true satisfies Equal<Effect.Services<typeof keptLaunch>, Host | Scope.Scope>

const another = Plugin.service("another")<string>()
const newBody = Plugin.makeGraph(graph.nodes.map((node) => ({ ...node, effect: Effect.service(another) })))
const changedLaunch = App.launch(newBody)
true satisfies Equal<Effect.Services<typeof changedLaunch>, Scope.Scope | Plugin.PluginId<"another">>

Plugin.makeGraph([{ requirements: [], provides: [db, another], effect: Effect.succeed("ok") }])
// @ts-expect-error A number is not a string service.
Plugin.makeGraph([{ requirements: [], provides: [db], effect: Effect.succeed(12) }])
const numberTag = Plugin.service("number")<number>()
// @ts-expect-error The effect value has to satisfy every advertised service.
Plugin.makeGraph([{ requirements: [], provides: [db, numberTag], effect: Effect.succeed(12) }])
// @ts-expect-error A valid node next to an incompatible node cannot cover the mismatch.
Plugin.makeGraph([listed, { requirements: [], provides: [db], effect: Effect.succeed(12) }])
