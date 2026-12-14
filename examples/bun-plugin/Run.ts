import { Plugin } from "@etsc/bun-plugin/auto"
import { App } from "@etsc/core"
import { Console, Effect } from "effect"

const Greeting = Plugin.service("demo/greeting")<{
  readonly greet: (name: string) => string
}>()
const Welcome = Plugin.service("demo/welcome")<string>()

const welcome = Plugin.effect(Welcome, function*() {
  const greeting = yield* Greeting
  return greeting.greet("Cordis")
})
const greeting = Plugin.effect(Greeting, function*() {
  return { greet: (name) => `Hello, ${name}!` }
})

await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(Plugin.mergeAll(welcome, greeting))
  yield* Console.log(yield* app.registry.get(Welcome))
})))
