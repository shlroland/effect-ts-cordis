import {
  AgentLoop,
  Llm,
  Model,
  plugin as agentRuntimePlugin,
  SessionManager,
  ToolError,
  type ToolEvents,
  Tools,
  toolsPlugin
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Events, Instance, Plugin } from "@etsc/core"
import { memorySessionPersistencePlugin } from "@etsc/session-persistence"
import { shellToolsPlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, Fiber, FileSystem, Schema } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { ShellRunner } from "../../packages/workspace-tools/src/shell/ShellRunner.ts"
import { modelStream } from "../agent/model-stream.ts"

const decodeLogPath = Schema.decodeUnknownSync(Schema.Struct({ fullOutputPath: Schema.String }))

test("shell runs in its workspace, reports nonzero exits and respects approval", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${cwd}/example`, "workspace")
      const graph = shellToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      expect(
        yield* ShellRunner.pipe(
          Effect.flatMap((runner) => runner.run({ command: "cat example" })),
          Effect.provide(ShellRunner.layer({ cwd }))
        )
      ).toEqual({
        status: "exited",
        exitCode: 0,
        output: "workspace",
        truncated: false
      })
      const result = yield* tools.execute("shell", { command: "cat example && printf failure >&2; exit 7" })
      expect(result).toEqual({
        status: "exited",
        exitCode: 7,
        output: expect.stringContaining("workspace"),
        truncated: false
      })
      expect(result).toMatchObject({ output: expect.stringContaining("failure") })
      yield* Events.typed<ToolEvents>(launched.events).on(
        "etsc/tools/pre-execute",
        () => Effect.fail(new ToolError({ message: "Denied" }))
      )
      const denied = yield* Effect.flip(tools.execute("shell", { command: "printf unexpected > denied" }))
      expect(denied.message).toBe("Denied")
      expect(yield* fs.exists(`${cwd}/denied`)).toBe(false)
      yield* Instance.dispose(launched.root)
      expect(yield* tools.list).toEqual([])
    })).pipe(Effect.provide(layer))
  ))

test("shell profiles return a bounded output tail and keep the complete log", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${cwd}/package.json`, JSON.stringify({ private: true }))
      yield* fs.writeFileString(
        `${cwd}/profile.toml`,
        `
[[plugins]]
id = "tools"
name = "@etsc/agent-runtime/tools"

[[plugins]]
id = "workspace-shell"
name = "@etsc/workspace-tools/shell"
config = { cwd = ${JSON.stringify(cwd)}, maxOutputBytes = 8, maxOutputLines = 2 }
`
      )
      const { launched } = yield* boot({
        profileDir: cwd,
        installAnchor: join(import.meta.dir, "../../packages/workspace-tools/package.json")
      })
      const tools = yield* launched.registry.get(Tools)
      const result = yield* tools.execute("shell", {
        command: "{ awk 'BEGIN { for (i = 0; i < 200000; i++) printf \"x\" }'; printf '\\nA你bcdefg\\n'; } >&2",
        timeoutMs: 2000
      })
      expect(result).toEqual({
        status: "exited",
        exitCode: 0,
        output: "bcdefg\n",
        truncated: true,
        fullOutputPath: expect.any(String)
      })
      const { fullOutputPath } = decodeLogPath(result)
      expect(yield* fs.readFileString(fullOutputPath)).toBe("x".repeat(200000) + "\nA你bcdefg\n")

      const lines = yield* tools.execute("shell", { command: "printf 'a\\nb\\nc\\n'" })
      expect(lines).toMatchObject({ output: "b\nc\n", truncated: true })
      expect(yield* fs.readFileString(decodeLogPath(lines).fullOutputPath)).toBe("a\nb\nc\n")
      yield* Instance.dispose(launched.root)
      expect(yield* fs.exists(fullOutputPath)).toBe(false)
    })).pipe(Effect.provide(layer))
  ))

test("an agent can read earlier output using the log path in the shell tool result", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const { registry } = yield* App.launch(Plugin.mergeAll(
        memorySessionPersistencePlugin(),
        agentRuntimePlugin(),
        workspaceToolsPlugin({ cwd }),
        shellToolsPlugin({ cwd, maxOutputLines: 2 })
      ))
      const llm = yield* registry.get(Llm)
      const loop = yield* registry.get(AgentLoop)
      const session = yield* (yield* registry.get(SessionManager)).create
      let requests = 0
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt }) =>
          modelStream(Effect.sync(() => {
            requests++
            if (requests === 1) {
              return [{
                type: "tool-call",
                id: "shell-call",
                name: "shell",
                params: { command: "printf 'first line\\nprogress\\ndone\\n'" }
              }]
            }

            const message = prompt.content.at(-1)
            if (requests === 2) {
              expect(message).toMatchObject({
                role: "tool",
                content: [{
                  type: "tool-result",
                  id: "shell-call",
                  name: "shell",
                  isFailure: false,
                  result: { status: "exited", exitCode: 0, output: "progress\ndone\n", truncated: true }
                }]
              })
              const result = message?.role === "tool" ? message.content[0] : undefined
              const { fullOutputPath } = decodeLogPath(result?.type === "tool-result" ? result.result : undefined)
              return [{
                type: "tool-call",
                id: "read-call",
                name: "read",
                params: { path: fullOutputPath, offset: 1, limit: 1 }
              }]
            }

            expect(message).toMatchObject({
              role: "tool",
              content: [{
                type: "tool-result",
                id: "read-call",
                name: "read",
                isFailure: false,
                result: {
                  content: "first line\n",
                  range: { startLine: 1, endLine: 1 },
                  continuation: { kind: "next", offset: 2 }
                }
              }]
            })
            return [{ type: "text-delta", id: "reply", delta: "first line" }]
          }))
      })
      const ref = Model.make({ providerId: "test", id: "test" })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))

      expect(yield* loop.runTurn({ session, model: ref, text: "What was the first line?" })).toBe(
        "first line"
      )
      expect(requests).toBe(3)
    })).pipe(Effect.provide(layer))
  ))

test("shell stops the command and its child on timeout or interruption", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const graph = shellToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin()))
      const launched = yield* App.launch(graph)
      const tools = yield* launched.registry.get(Tools)
      const command = `
        sleep 8 &
        child=$!
        trap 'wait "$child"; exit 0' TERM
        printf '%s\n' "$child" > ready.tmp
        mv ready.tmp ready
        printf started
        wait "$child"
      `
      const childPid = fs.readFileString(`${cwd}/ready`).pipe(Effect.map(Number))
      expect(yield* tools.execute("shell", { command, timeoutMs: 1000 })).toMatchObject({
        status: "timed-out",
        output: "started"
      })
      const timedOutPid = yield* childPid
      expect(timedOutPid).toBeGreaterThan(0)
      expect(() => process.kill(timedOutPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))

      yield* fs.remove(`${cwd}/ready`)
      const running = yield* Effect.forkScoped(tools.execute("shell", { command }))
      while (!(yield* fs.exists(`${cwd}/ready`))) yield* Effect.sleep("10 millis")
      const interruptedPid = yield* childPid
      expect(interruptedPid).toBeGreaterThan(0)
      yield* Fiber.interrupt(running)
      expect(() => process.kill(interruptedPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
    })).pipe(Effect.provide(layer), Effect.timeout("5 seconds"))
  ), 6000)
