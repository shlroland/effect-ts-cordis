import { Plugin as P } from "@etsc/bun-plugin/auto"
import { App } from "@etsc/core"
import { Context, Effect } from "effect"
import assert from "node:assert/strict"
import { Store } from "./Store.ts"

class Host extends Context.Service<Host, string>()("fixture/host") {}
type StoreId = P.PluginId<"fixture/store">
const indirect: Effect.Effect<string, never, StoreId> = Store
const Output = P.service("fixture/out")<{ format: (suffix: string) => string }>()
const provider = P.effect(Store, function*() {
  return "store"
})
const reader = P.effect(Output, function*() {
  const value = (yield* indirect) + (yield* Host)
  return { format: (suffix) => value + suffix }
})
const seen: Array<string> = []
const listener = P.gen(function*() {
  seen.push((yield* Output).format("?"))
})
const launch = App.launch(P.mergeAll(listener, reader, provider))
const program = Effect.scoped(launch)
type Services = Effect.Services<typeof program>
true satisfies ([Services] extends [Host] ? [Host] extends [Services] ? true : false : false)

export const run = async () => {
  await Effect.runPromise(program.pipe(Effect.provideService(Host, "!")))
  assert.deepEqual(seen, ["store!?"])
}
