import { App, Instance, Plugin } from "@etsc/core"
import {
  bind,
  type Command,
  type Driver,
  Environment,
  EnvironmentError,
  externalEnvironmentPlugin,
  plugin,
  type Provider,
  providerPlugin
} from "@etsc/environment"
import { expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber, Path, Scope, Stream } from "effect"

const command: Command = { command: "tool", args: ["a b"], cwd: "/project", output: "merged" }

const fixture = Effect.gen(function*() {
  const path = yield* Path.Path
  const events: Array<string> = []
  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event)
    })
  const started = yield* Deferred.make<void>()
  const driver: Driver = {
    path,
    files: {
      stat: () => Effect.die("unexpected stat"),
      open: () => Effect.die("unexpected open")
    },
    spawner: {
      modes: ["merged"],
      spawn: Effect.fnUntraced(function*(input, id) {
        yield* record("start " + id)
        yield* Effect.addFinalizer(() => record("close " + id))
        if (input.command === "pending") {
          yield* Deferred.succeed(started, undefined)
          return yield* Effect.never
        }
        if (input.command === "lost") {
          return yield* new EnvironmentError({
            reason: "UnknownOutcome",
            operationId: id,
            message: "acknowledgement lost"
          })
        }
        return {
          output: { mode: "merged" as const, all: Stream.empty },
          cancel: record("cancel " + id),
          exitCode: Effect.succeed(0)
        }
      })
    }
  }
  const provider: Provider = {
    acquire: Effect.fnUntraced(function*(id) {
      if (id === "temporary") yield* Effect.addFinalizer(() => record("destroy"))
      yield* Effect.addFinalizer(() => record("disconnect"))
      if (id === "broken") return yield* new EnvironmentError({ reason: "Unavailable", message: "broken" })
      return driver
    })
  }
  return { provider, events, started, driver }
})

const run = <A, E>(task: Effect.Effect<A, E, Scope.Scope | Path.Path>) =>
  Effect.runPromise(Effect.scoped(task).pipe(Effect.provide(Path.layer)))

test("partial setup and unsupported modes release immediately, without a local fallback", () =>
  run(Effect.gen(function*() {
    const { provider, events, driver } = yield* fixture
    expect((yield* Effect.flip(bind(provider, "broken"))).reason).toBe("Unavailable")
    expect((yield* Effect.flip(bind(provider, "temporary", ["split"]))).reason).toBe("Unsupported")
    expect(events).toEqual(["disconnect", "disconnect", "destroy"])
    const filesOnly = yield* bind(
      { acquire: () => Effect.succeed({ path: driver.path, files: driver.files }) },
      "files"
    )
    expect(filesOnly.modes).toEqual([])
    expect((yield* Effect.flip(filesOnly.spawn(command))).reason).toBe("Unsupported")
  })))

test("caller cancellation and binding disposal release only their own resources", () =>
  run(Effect.gen(function*() {
    const { provider, events } = yield* fixture
    const owner = yield* Scope.fork(yield* Effect.scope)
    const env = yield* bind(provider, "temporary").pipe(Scope.provide(owner))
    const second = yield* env.spawn(command)
    const first = yield* Effect.scoped(Effect.gen(function*() {
      const child = yield* env.spawn(command)
      yield* child.cancel
      yield* child.cancel
      return child.operationId
    }))
    expect(yield* second.exitCode).toBe(0)
    const id = second.operationId
    expect(events).toEqual(["start " + id, "start " + first, "cancel " + first, "close " + first])
    yield* Scope.close(owner, Exit.void)
    expect((yield* Effect.flip(env.spawn(command))).reason).toBe("Unavailable")
    expect(events.slice(4)).toEqual(["close " + id, "disconnect", "destroy"])
  })))

test("a lost acknowledgement reports one attempt and never replays a command", () =>
  run(Effect.gen(function*() {
    const { provider, events } = yield* fixture
    const env = yield* bind(provider, "borrowed")
    const error = yield* Effect.flip(env.spawn({ ...command, command: "lost" }))
    if (error._tag !== "EnvironmentError") return yield* Effect.die(error)
    expect(error.reason).toBe("UnknownOutcome")
    expect(events).toEqual(["start " + error.operationId, "close " + error.operationId])
  })))

test("external plugin unload interrupts pending acquisition and retires the old binding", () =>
  run(Effect.gen(function*() {
    const { provider, events, started } = yield* fixture
    const graph = externalEnvironmentPlugin("borrowed", ["merged"]).pipe(Plugin.provide(providerPlugin(provider)))
    const app = yield* App.launch(graph)
    const old = yield* app.registry.get(Environment)
    const pending = yield* old.spawn({ ...command, command: "pending" }).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    yield* Instance.dispose(app.root)
    expect(Exit.isFailure(yield* Fiber.await(pending))).toBe(true)
    expect(events.map((item) => item.split(" ")[0])).toEqual(["start", "close", "disconnect"])
    const nextApp = yield* App.launch(graph)
    const next = yield* nextApp.registry.get(Environment)
    expect(next.id).toBe(old.id)
    expect(next.bindingId).not.toBe(old.bindingId)
    expect((yield* Effect.flip(old.files.open("x"))).reason).toBe("Unavailable")
  })))

test("misspelled provider and ambiguous profile selections fail closed", () => {
  expect(() => plugin({ config: { provider: "remtoe" } })).toThrow()
  expect(() => plugin({ config: { id: "remote" } })).toThrow()
})
