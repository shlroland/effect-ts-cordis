import { attach } from "@etsc/agent-headless"
import { memorySessionPersistencePlugin, plugin as runtime } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { Effect, Fiber, Stream } from "effect"
import { createAgent, printEvent, type Render, task } from "./Task.ts"

export const runOneShot = (render: Render) =>
  Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(memorySessionPersistencePlugin(), runtime()))
    const agent = yield* createAgent(app)
    const connection = yield* attach(agent)
    const reader = yield* Effect.forkScoped(Stream.runForEach(connection.events, render))
    const submission = yield* agent.submit(task)
    const result = yield* Effect.exit(submission.await)

    // Only this command owns the Agent. Close the feed and drain accepted events before exiting.
    yield* agent.dispose
    yield* Fiber.join(reader)
    return yield* result
  }))

if (import.meta.main) await Effect.runPromise(runOneShot(printEvent))
