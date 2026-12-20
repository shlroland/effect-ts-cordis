import { ToolError, Tools, toolsPlugin } from "@etsc/agent-runtime"
import { Events, Instance, Plugin, Registry } from "@etsc/core"
import { Console, Effect, Ref, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { Notes } from "../services/Notes.ts"

interface NoteEvents {
  readonly "note/read": { readonly payload: undefined; readonly error: never }
}

const memoryNotes = () => {
  const entries = new Map<string, string>()
  return Notes.of({
    save: (key, text) =>
      Effect.sync(() => {
        entries.set(key, text)
      }),
    get: (key) => Effect.sync(() => entries.get(key) ?? null)
  })
}

const waitFor = (instance: Instance.Instance, status: Instance.InstanceStatus) =>
  instance.states.pipe(
    Stream.filter((state) => state.status === status),
    Stream.take(1),
    Stream.runDrain,
    Effect.timeout("2 seconds")
  )

const program = Effect.scoped(Effect.gen(function*() {
  const registry = yield* Registry.Registry
  const hub = yield* Events.make()
  const events = Events.typed<NoteEvents>(hub)
  const activations = yield* Ref.make(0)
  const cleanups = yield* Ref.make(0)
  const Consumer = Plugin.service("example/lifecycle-consumer")<{ readonly generation: number }>()
  const ConsumerLive = Plugin.effect(Consumer, function*() {
    const notes = yield* Notes
    const tools = yield* Tools
    const bus = yield* Events.as<NoteEvents>()
    const generation = yield* Ref.updateAndGet(activations, (n) => n + 1)
    yield* Effect.addFinalizer(() => Ref.update(cleanups, (n) => n + 1))
    yield* tools.register({
      name: "read_note",
      description: "Read the greeting note",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => notes.get("greeting").pipe(Effect.mapError(() => new ToolError({ message: "Read failed" })))
    })
    yield* bus.on("note/read", () => Console.log(`Listener generation: ${generation}`))
    return { generation }
  }).pipe(Plugin.requires([Notes, Tools]))

  const root = yield* Effect.acquireRelease(
    Instance.use(Plugin.mergeAll(toolsPlugin(), ConsumerLive), { events: hub }),
    Instance.dispose
  )
  const children = yield* root.children
  const consumer = children.find((child) => child.name === Consumer.pluginKey)
  const toolInstance = children.find((child) => child.name === Tools.pluginKey)
  assert.ok(consumer)
  assert.ok(toolInstance)
  yield* waitFor(toolInstance, "Active")
  const tools = yield* registry.get(Tools)
  assert.equal(yield* consumer.status, "Pending")
  assert.equal(yield* Ref.get(activations), 0)
  yield* Console.log("Missing Notes: Pending, activations=0")

  const first = memoryNotes()
  yield* first.save("greeting", "first")
  yield* registry.provide(Notes, first)
  yield* waitFor(consumer, "Active")
  assert.equal(yield* tools.execute("read_note", {}), "first")
  yield* events.serial("note/read", undefined)
  yield* Console.log("First provider: Active, read_note=first")

  yield* registry.unregister(Notes)
  yield* waitFor(consumer, "Pending")
  assert.equal((yield* tools.list).length, 0)
  assert.equal((yield* events.callbacks("note/read", undefined)).length, 0)
  assert.equal(yield* Ref.get(cleanups), 1)
  yield* Console.log("Withdrawn: Pending, tools=0, listeners=0, cleanups=1")

  const second = memoryNotes()
  yield* second.save("greeting", "second")
  yield* registry.provide(Notes, second)
  yield* waitFor(consumer, "Active")
  assert.equal(yield* Ref.get(activations), 2)
  assert.equal((yield* tools.list).length, 1)
  assert.equal((yield* events.callbacks("note/read", undefined)).length, 1)
  assert.equal(yield* tools.execute("read_note", {}), "second")
  yield* events.serial("note/read", undefined)
  yield* Console.log("Replacement: Active, read_note=second, activations=2")

  yield* Instance.dispose(consumer)
  yield* registry.unregister(Notes)
  yield* registry.provide(Notes, memoryNotes())
  assert.equal(yield* consumer.status, "Disposed")
  assert.equal(yield* Ref.get(activations), 2)
  assert.equal(yield* Ref.get(cleanups), 2)
  assert.equal((yield* tools.list).length, 0)
  assert.equal((yield* events.callbacks("note/read", undefined)).length, 0)
  yield* Console.log("After dispose and restore: Disposed, activations=2, cleanups=2")
  yield* registry.unregister(Notes)
})).pipe(Effect.provide(Registry.layer))

await Effect.runPromise(program)
