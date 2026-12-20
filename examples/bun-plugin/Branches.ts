import { Plugin } from "@etsc/bun-plugin/auto"
import { Instance, Registry } from "@etsc/core"
import { Console, Effect, Option, Stream } from "effect"
import assert from "node:assert/strict"
import { awaitStatus } from "../AwaitStatus.ts"

const Local = Plugin.service("notes/local")<string>()
const Remote = Plugin.service("notes/remote")<string>()
const Preview = Plugin.service("notes/preview")<string>()
const readLocal = Effect.fnUntraced(function*() {
  return yield* Local
})

let starts = 0
const chooseInSetup = (useRemote: boolean) =>
  Plugin.effect(Preview, function*() {
    starts++
    return useRemote ? yield* Remote : yield* readLocal()
  })

const chooseInGraph = (useRemote: boolean) =>
  useRemote
    ? Plugin.effect(Preview, function*() {
      return yield* Remote
    })
    : Plugin.effect(Preview, function*() {
      return yield* readLocal()
    })

const inside = chooseInSetup(false)
const outside: typeof inside = chooseInGraph(false)
const keys = (graph: typeof inside) => graph.nodes[0]!.requirements.map((tag) => tag.pluginKey)

const observeInside = Effect.gen(function*() {
  const registry = yield* Registry.Registry
  const root = yield* Effect.acquireRelease(Instance.use(inside), Instance.dispose)
  const [child] = yield* root.children
  assert.ok(child)
  const pending = child.states.pipe(
    Stream.filter((state) => state.status === "Pending" && Option.isSome(state.waitReason)),
    Stream.runHead,
    Effect.timeout("5 seconds")
  )
  const state = Option.getOrThrow(yield* pending)
  const reason = Option.getOrThrow(state.waitReason)
  assert.match(reason, /notes\/remote/)
  assert.equal(starts, 0)
  yield* Console.log("Pending:", reason, "| starts:", starts)

  yield* registry.provide(Remote, "published")
  yield* awaitStatus(child, "Active")
  const preview = yield* registry.get(Preview)
  assert.equal(preview, "draft")
  assert.equal(starts, 1)
  yield* Console.log("Both available:", preview, "| starts:", starts)
  yield* registry.unregister(Remote)
  yield* pending
  assert.equal(yield* Effect.isFailure(registry.get(Preview)), true)
  yield* Console.log("Remote removed:", yield* child.status)
})

const demo = Effect.gen(function*() {
  assert.deepEqual(keys(inside), [Local.pluginKey, Remote.pluginKey])
  assert.deepEqual(keys(outside), [Local.pluginKey])
  assert.equal(starts, 0)
  yield* Console.log("Inside setup:", keys(inside).join(", "))
  yield* Console.log("Outside setup:", keys(outside).join(", "))

  const registry = yield* Registry.Registry
  yield* registry.provide(Local, "draft")
  yield* Effect.scoped(observeInside)

  const root = yield* Effect.acquireRelease(Instance.use(outside), Instance.dispose)
  const [child] = yield* root.children
  assert.ok(child)
  yield* awaitStatus(child, "Active")
  const result = yield* registry.get(Preview)
  assert.equal(result, "draft")
  yield* Console.log("Outside setup with Local alone:", result)
})

await Effect.runPromise(demo.pipe(Effect.scoped, Effect.provide(Registry.layer)))
