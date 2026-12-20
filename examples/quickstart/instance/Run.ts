import { Instance, Plugin, Registry } from "@etsc/core"
import { Console, Deferred, Effect, Stream } from "effect"
import assert from "node:assert/strict"

const Source = Plugin.service("example/source")<{ readonly text: string }>()
const Preview = Plugin.service("example/preview")<{ readonly text: string }>()

const program = Effect.scoped(Effect.gen(function*() {
  const registry = yield* Registry.Registry
  const started = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const released: Array<string> = []

  const PreviewLive = Plugin.effect(Preview, function*() {
    const source = yield* Source
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        released.push(source.text)
      })
    )
    if (source.text === "first") {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(resume)
    }
    return { text: source.text }
  }).pipe(Plugin.requires([Source]))

  const owner = yield* Effect.acquireRelease(Instance.make({ name: "source" }), Instance.dispose)
  yield* owner.transition("Loading")
  yield* owner.transition("Active")
  yield* registry.provide(Source, { text: "first" }, undefined, owner)
  yield* Effect.addFinalizer(() => registry.unregister(Source))
  const root = yield* Effect.acquireRelease(Instance.use(PreviewLive), Instance.dispose)
  const [child] = yield* root.children
  assert.ok(child)

  yield* Deferred.await(started)
  assert.equal(yield* child.status, "Loading")
  yield* registry.provide(Source, { text: "second" }, undefined, owner)
  yield* Deferred.succeed(resume, undefined)

  const transitions = yield* child.lifecycle.pipe(
    Stream.filter((event) => event._tag === "StatusChanged"),
    Stream.map((event) => event.to),
    Stream.takeUntil((status) => status === "Active"),
    Stream.runCollect
  )
  assert.deepEqual(transitions, ["Loading", "Unloading", "Pending", "Loading", "Active"])
  assert.deepEqual(released, ["first"])
  const preview = yield* registry.get(Preview)
  assert.equal(preview.text, "second")
  yield* Console.log("Pending ->", transitions.join(" -> "))
  yield* Console.log("Preview:", preview.text)
  yield* Instance.dispose(child)
  assert.deepEqual(released, ["first", "second"])
  yield* Console.log("Released:", released.join(", "))
})).pipe(Effect.provide(Registry.layer), Effect.timeout("5 seconds"))

await Effect.runPromise(program)
