import { Approval, type ApprovalRequest, permissionsPlugin } from "@etsc/agent-permissions"
import {
  AgentLoop,
  Llm,
  Model,
  plugin as agentRuntimePlugin,
  SessionId,
  SessionManager,
  sessionManagerPlugin,
  Tools,
  toolsPlugin,
  TurnId
} from "@etsc/agent-runtime"
import { App, Instance, Plugin } from "@etsc/core"
import {
  type Driver,
  Environment,
  EnvironmentError,
  externalEnvironmentPlugin,
  providerPlugin
} from "@etsc/environment"
import { localProvider } from "@etsc/environment/local"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { searchToolsPlugin, shellToolsPlugin, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber, FileSystem, Path, Queue, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { ChildProcessSpawner } from "effect/process"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { modelStream } from "../agent/model-stream.ts"

const filename = "note.txt"
const readInput = { path: filename }
const shellInput = { command: "cat note.txt" }
const stableId = "checkout"

const makeTarget = Effect.fnUntraced(function*(cwd: string, content: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const target = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  const file = path.join(target, filename)
  yield* fs.writeFileString(file, content)
  const physical = (p: string) => {
    const relative = path.relative(cwd, p)
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Unexpected path: ${p}`)
    return path.join(target, relative)
  }
  const local = yield* (yield* localProvider).acquire()
  const access = local.files.workspace!
  const events: Array<string> = []
  const pending = yield* Queue.unbounded<string>()
  const disconnected = yield* Deferred.make<void>()
  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event)
    })
  const driver: Driver = {
    path,
    files: {
      stat: (p) => local.files.stat(physical(p)),
      open: (p) => local.files.open(physical(p)),
      workspace: {
        realPath: (p) =>
          access.realPath(physical(p)).pipe(
            Effect.map((canonical) => path.join(cwd, path.relative(target, canonical)))
          ),
        lstat: (p) => access.lstat(physical(p)),
        snapshot: (p) => access.snapshot(physical(p)),
        commit: (change) => access.commit({ ...change, path: physical(change.path) })
      }
    },
    spawner: {
      modes: ["merged", "split"],
      spawn: Effect.fnUntraced(function*(command, id) {
        expect(command.cwd).toBe(cwd)
        yield* record(`start ${id}`)
        yield* Effect.addFinalizer(() => record(`close ${id}`))
        const encoder = new TextEncoder()
        const cancel = Effect.void
        if (command.output === "split") {
          expect(command.command).toBe("rg")
          expect(command.args.at(-1)).toBe("./note.txt")
          const text = yield* fs.readFileString(file)
          const pattern = command.args.at(-2)!
          const found = text.includes(pattern)
          const match = {
            type: "match",
            data: { path: { text: filename }, lines: { text }, line_number: 1, submatches: [{ start: 0 }] }
          }
          return {
            output: {
              mode: "split" as const,
              stdout: found ? Stream.make(encoder.encode(JSON.stringify(match) + "\n")) : Stream.empty,
              stderr: Stream.empty
            },
            exitCode: Effect.succeed(found ? 0 : 1),
            cancel
          }
        }
        expect(command.command).toBe("/bin/sh")
        const [flag, script] = command.args
        expect(flag).toBe("-c")
        if (script === "wait for result") {
          return {
            output: { mode: "merged" as const, all: Stream.empty },
            exitCode: Queue.offer(pending, id).pipe(
              Effect.andThen(Deferred.await(disconnected)),
              Effect.andThen(Effect.fail(
                new EnvironmentError({
                  reason: "UnknownOutcome",
                  operationId: id,
                  message: "Connection lost while awaiting exit status"
                })
              ))
            ),
            cancel
          }
        }
        expect(script).toBe(shellInput.command)
        const text = yield* fs.readFileString(file)
        return {
          output: { mode: "merged" as const, all: Stream.make(encoder.encode(text)) },
          exitCode: Effect.succeed(0),
          cancel
        }
      })
    }
  }
  const graph = externalEnvironmentPlugin(stableId, ["merged", "split"]).pipe(
    Plugin.provide(providerPlugin({
      acquire: () =>
        record("acquire").pipe(
          Effect.andThen(Effect.addFinalizer(() => record("release"))),
          Effect.as(driver)
        )
    }))
  )
  return { graph, events, file, pending, disconnect: Deferred.succeed(disconnected, undefined) }
})

const fixture = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
  yield* fs.writeFileString(join(cwd, filename), "host\n")
  return { fs, cwd }
})

type TestTarget = Effect.Success<ReturnType<typeof makeTarget>>

const withTarget = (cwd: string, graph: TestTarget["graph"]) =>
  Plugin.mergeAll(
    graph,
    workspacePlugin({ cwd, root: cwd, environment: "bound" }),
    workspaceToolsPlugin(),
    searchToolsPlugin(),
    shellToolsPlugin()
  )

const openInteractive = Effect.fnUntraced(function*(
  cwd: string,
  target: TestTarget
) {
  const app = yield* App.launch(Plugin.mergeAll(
    withTarget(cwd, target.graph),
    toolsPlugin(),
    permissionsPlugin({ interactive: true })
  ))
  const tools = yield* app.registry.get(Tools)
  const approval = yield* app.registry.get(Approval)
  const requests = yield* Queue.unbounded<ApprovalRequest>()
  yield* app.events.on("etsc/approval/requested", (request) => Queue.offer(requests, request))
  return {
    app,
    tools,
    snapshot: yield* tools.snapshot,
    approval,
    next: Queue.take(requests),
    binding: yield* app.registry.get(Environment)
  }
})

test("the file and process tools share one target while independent graphs use the same paths", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, cwd } = yield* fixture
      const left = yield* makeTarget(cwd, "left original\n")
      const right = yield* makeTarget(cwd, "right original\n")
      const hostSpawner = ChildProcessSpawner.make(() => Effect.die("Unexpected host process"))
      const launch = (target: typeof left) =>
        openInteractive(cwd, target).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, hostSpawner),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              makeTempDirectoryScoped: fs.makeTempDirectoryScoped
            })
          )
        )
      const a = yield* launch(left)
      const b = yield* launch(right)
      expect(a.binding.id).toBe(b.binding.id)
      expect(a.binding.bindingId).not.toBe(b.binding.bindingId)
      const turn = { sessionId: SessionId.make(crypto.randomUUID()), turnId: TurnId.make(crypto.randomUUID()), step: 0 }
      const aRead = yield* Effect.forkChild(
        a.snapshot.execute("read", readInput, undefined, { ...turn, callId: "a-read" })
      )
      const bRead = yield* Effect.forkChild(
        b.snapshot.execute("read", readInput, undefined, { ...turn, callId: "b-read" })
      )
      const first = yield* a.next
      const second = yield* b.next
      const logical = join(cwd, filename)
      expect(first.targets).toEqual([{ action: "read", resource: logical, bindingId: a.binding.bindingId }])
      expect(second.targets).toEqual([{ action: "read", resource: logical, bindingId: b.binding.bindingId }])
      expect(yield* b.approval.respond({ ...first, decision: "allow-session" })).toBe(false)
      expect(yield* a.approval.respond({ ...first, decision: "allow-session" })).toBe(true)
      expect(yield* Fiber.join(aRead)).toMatchObject({ content: "left original\n" })
      expect(yield* b.approval.pending).toEqual([second])
      expect(yield* b.approval.respond({ ...second, decision: "allow-session" })).toBe(true)
      expect(yield* Fiber.join(bRead)).toMatchObject({ content: "right original\n" })

      const edit = yield* Effect.forkChild(
        a.tools.execute("edit", { path: filename, oldText: "left original", newText: "left updated" })
      )
      const editRequest = yield* a.next
      expect(editRequest.targets).toEqual([{ action: "edit", resource: logical, bindingId: a.binding.bindingId }])
      expect(yield* a.approval.respond({ ...editRequest, decision: "allow-once" })).toBe(true)
      yield* Fiber.join(edit)
      const search = yield* Effect.forkChild(a.tools.execute("search", { ...readInput, pattern: "left updated" }))
      expect(yield* a.approval.respond({ ...yield* a.next, decision: "allow-once" })).toBe(true)
      expect(yield* Fiber.join(search)).toMatchObject({ matches: [{ path: logical, line: 1, text: "left updated" }] })
      const shell = yield* Effect.forkChild(a.tools.execute("shell", shellInput))
      expect(yield* a.approval.respond({ ...yield* a.next, decision: "allow-once" })).toBe(true)
      expect(yield* Fiber.join(shell)).toMatchObject({ status: "exited", exitCode: 0, output: "left updated\n" })

      yield* Instance.dispose(a.app.root)
      expect(left.events.map((event) => event.split(" ")[0])).toEqual([
        "acquire",
        "start",
        "close",
        "start",
        "close",
        "release"
      ])
      expect(yield* b.snapshot.execute("read", readInput, undefined, { ...turn, callId: "b-again" })).toMatchObject({
        content: "right original\n"
      })
      expect(right.events).toEqual(["acquire"])
      expect(yield* fs.readFileString(logical)).toBe("host\n")
    })).pipe(Effect.provide(layer), Effect.timeout("5 seconds"))
  ))

test("unloading only the environment withdraws approval and stops an in-flight command", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { cwd } = yield* fixture
      const target = yield* makeTarget(cwd, "target\n")
      const current = yield* openInteractive(cwd, target)
      const running = yield* Effect.forkChild(
        Effect.flip(current.tools.execute("shell", { command: "wait for result" }))
      )
      expect(yield* current.approval.respond({ ...yield* current.next, decision: "allow-once" })).toBe(true)
      const operation = yield* Queue.take(target.pending)
      const pending = yield* Effect.forkChild(Effect.flip(current.tools.execute("shell", shellInput)))
      const request = yield* current.next
      const owner = (yield* current.app.root.children).find(({ name }) => name === Environment.pluginKey)!
      yield* Instance.dispose(owner)
      expect(yield* current.app.registry.get(Approval)).toBe(current.approval)
      expect((yield* Fiber.join(pending)).message).toBe("Environment binding closed")
      expect((yield* Fiber.join(running)).message).toBe("Environment binding closed")
      expect(yield* current.approval.pending).toEqual([])
      expect(yield* current.approval.respond({ ...request, decision: "allow-once" })).toBe(false)
      expect(target.events).toEqual(["acquire", `start ${operation}`, `close ${operation}`, "release"])
    })).pipe(Effect.provide(layer), Effect.timeout("2 seconds"))
  ))

test("a disconnect during a command reports failure, releases it and does not replay", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { cwd } = yield* fixture
      const target = yield* makeTarget(cwd, "target\n")
      const current = yield* openInteractive(cwd, target)
      const failing = yield* Effect.forkChild(
        Effect.flip(current.tools.execute("shell", { command: "wait for result" }))
      )
      expect(yield* current.approval.respond({ ...yield* current.next, decision: "allow-once" })).toBe(true)
      const operation = yield* Queue.take(target.pending)
      yield* target.disconnect
      const failure = yield* Fiber.join(failing)
      expect(failure.message).toContain("Connection lost")
      expect(failure.message).toMatch(/outcome.*unknown/i)
      expect(target.events).toEqual(["acquire", `start ${operation}`, `close ${operation}`])
      yield* Instance.dispose(current.app.root)
      expect(target.events.at(-1)).toBe("release")
    })).pipe(Effect.provide(layer), Effect.timeout("5 seconds"))
  ))

test("resuming JSONL history leaves environment acquisition to the host graph", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { fs, cwd } = yield* fixture
      const target = yield* makeTarget(cwd, "target\n")
      const sessions = yield* fs.makeTempDirectoryScoped()
      const persistence = jsonlSessionPersistencePlugin({ root: sessions })
      const original = yield* Effect.scoped(Effect.gen(function*() {
        const app = yield* App.launch(Plugin.mergeAll(persistence, agentRuntimePlugin(), withTarget(cwd, target.graph)))
        const session = yield* (yield* app.registry.get(SessionManager)).create
        const llm = yield* app.registry.get(Llm)
        const model = yield* LanguageModel.make({
          generateText: () => Effect.die("Expected streaming"),
          streamText: ({ prompt }) =>
            modelStream(Effect.succeed(
              prompt.content.at(-1)?.role === "tool"
                ? [{ type: "text-delta", id: "answer", delta: "Read complete" }]
                : [{ type: "tool-call", id: "read", name: "read", params: readInput }]
            ))
        })
        const ref = Model.make({ providerId: "test", id: "test" })
        yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
        const loop = yield* app.registry.get(AgentLoop)
        expect(yield* loop.runTurn({ session, model: ref, text: "Read the note" })).toBe("Read complete")
        const binding = yield* app.registry.get(Environment)
        return { id: session.id, history: yield* session.contextHistory, bindingId: binding.bindingId }
      }))
      const app = yield* App.launch(Plugin.mergeAll(persistence, sessionManagerPlugin()))
      const restored = yield* (yield* app.registry.get(SessionManager)).resume(original.id)
      const history = yield* restored.contextHistory
      expect(history).toEqual(original.history)
      const records = JSON.stringify(yield* restored.records)
      expect(records).toContain("target")
      expect(records).not.toContain(original.bindingId)
      expect(target.events).toEqual(["acquire", "release"])
    })).pipe(Effect.provide(layer), Effect.timeout("5 seconds"))
  ))
