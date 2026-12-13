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
