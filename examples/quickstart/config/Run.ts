import { App, EngineContext, Instance, Plugin, Registry, ServiceConfig } from "@etsc/core"
import { Console, Effect, Ref, Schema, Stream } from "effect"
import { Notes } from "../services/Notes.ts"

const Settings = Schema.Struct({ prefix: Schema.String, suffix: Schema.String })

const ConfiguredNotesLive = Plugin.effect(Notes, function*() {
  const configs = yield* ServiceConfig.ServiceConfig
  const settings = yield* Schema.decodeUnknownEffect(Settings)(yield* configs.get(Notes.pluginKey))
  const entries = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
  return Notes.of({
    save: (key, text) =>
      Ref.update(entries, (current) => new Map(current).set(key, `${settings.prefix}${text}${settings.suffix}`)),
    get: (key) => Ref.get(entries).pipe(Effect.map((current) => current.get(key) ?? null))
  })
})

const mount = Effect.fn("mountNotes")(function*(name: string, context: EngineContext.EngineContext) {
  const root = yield* Effect.acquireRelease(
    Instance.use(ConfiguredNotesLive, { name, context }),
    Instance.dispose
  )
  for (const child of yield* root.children) {
    yield* child.states.pipe(
      Stream.filter((state) => state.status === "Active" || state.status === "Failed"),
      Stream.tap((state) =>
        state.status === "Failed" ? Effect.fail(new App.ChildFailed({ name, status: state.status })) : Effect.void
      ),
      Stream.runHead,
      Effect.timeout("2 seconds")
    )
  }
})

const program = Effect.scoped(Effect.gen(function*() {
  const registry = yield* Registry.Registry
  const defaults = EngineContext.intercept(EngineContext.make(), Notes.pluginKey, { prefix: "Default:", suffix: "!" })
  const contextA = EngineContext.intercept(
    EngineContext.isolate(defaults, Notes.pluginKey),
    Notes.pluginKey,
    { prefix: "A:" }
  )
  const contextB = EngineContext.intercept(
    EngineContext.isolate(defaults, Notes.pluginKey),
    Notes.pluginKey,
    { prefix: "B:" }
  )
  yield* mount("notes-a", contextA)
  yield* mount("notes-b", contextB)
  const notesA = yield* registry.get(Notes, EngineContext.realmFor(contextA, Notes.pluginKey))
  const notesB = yield* registry.get(Notes, EngineContext.realmFor(contextB, Notes.pluginKey))
  yield* notesA.save("greeting", "hello")
  yield* notesB.save("greeting", "world")
  yield* Console.log(yield* notesA.get("greeting"))
  yield* Console.log(yield* notesB.get("greeting"))
})).pipe(Effect.provide(Registry.layer))

await Effect.runPromise(program)
