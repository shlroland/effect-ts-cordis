import { createUserMessage } from "@deepseek-ai/dsh-llm"
import { SessionId, SessionStore } from "@deepseek-ai/dsh-session"
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection"
import { workspaceDependencyPaths } from "@deepseek-ai/dsh-tool-workspace-dependencies"
import { Sessions, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Cordis, Instance, Plugin } from "@etsc/core"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"

const InstallAnchor = join(import.meta.dir, "package.json")
const DshSessions = Plugin.service<SessionStore>("sessions")
const SessionProjections = Plugin.service<SessionProjectionRegistry>("sessionProjections")

export async function verifyMixedRuntime(format: "toml" | "dsh") {
  const dir = mkdtempSync(join(tmpdir(), "etsc-mixed-runtime-"))
  try {
    const payload = join(dir, "payload")
    const manifest = {
      desktopVersion: "1.0.0",
      platform: process.platform,
      arch: process.arch,
      python: "3.12.14",
      pythonPackages: { "python-docx": "1.2.0" }
    }
    const paths = workspaceDependencyPaths(payload, manifest)
    mkdirSync(dirname(paths.python), { recursive: true })
    mkdirSync(paths.pythonPackages, { recursive: true })
    writeFileSync(paths.python, "fixture")
    writeFileSync(join(payload, "runtime.json"), JSON.stringify(manifest))
    writeFileSync(join(dir, "package.json"), "{\"private\":true}")
    for (const file of format === "toml" ? ["profile.toml"] : ["cordis.yml", "cordis.patch.yml"]) {
      const contents = readFileSync(join(import.meta.dir, file), "utf8")
      writeFileSync(join(dir, file), contents.replace("\"PAYLOAD_PATH\"", JSON.stringify(payload)))
    }

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot({ profileDir: dir, installAnchor: InstallAnchor, format })
      const tools = yield* launched.registry.get(Tools)
      assert.deepEqual((yield* tools.list).map(({ name }) => name).sort(), ["load_workspace_dependencies", "uppercase"])
      assert.deepEqual(yield* tools.execute("load_workspace_dependencies", {}), paths)
      assert.equal(yield* tools.execute("uppercase", { text: "hello" }), "HELLO")

      const native = yield* launched.registry.get(Sessions)
      const dsh = yield* launched.registry.get(DshSessions)
      const projections = yield* launched.registry.get(SessionProjections)
      const projection = yield* Effect.promise(() =>
        projections.register({
          key: "mixed-runtime-user-count",
          stateSchema: z.number(),
          init: () => 0,
          apply: (count, event) => event.type === "user/message" ? count + 1 : count,
          stateVersion: 1
        })
      )
      const session = yield* native.open
      const dshSession = dsh.get(SessionId(session.id))
      assert(dshSession)
      yield* session.append({ kind: "user", text: "from Effect" })
      dshSession.append(
        "user/message",
        createUserMessage({
          content: [{ type: "text", text: "from DSH" }],
          source: { kind: "user" }
        }),
        { surfaceOp: "append" }
      )
      yield* session.append({ kind: "assistant", text: "from the native handler" })
      assert.deepEqual(yield* session.history, [
        { kind: "user", text: "from Effect" },
        { kind: "user", text: "from DSH" },
        { kind: "assistant", text: "from the native handler" }
      ])
      assert.deepEqual(yield* session.records, dshSession.snapshotEvents())
      assert.equal(projection.stateOf(dshSession), 2)

      const ctx = yield* Cordis.Context.from(launched)
      const cordisSessions = ctx.get("sessions")
      assert(cordisSessions instanceof SessionStore)
      let cordisId: string | undefined
      const cordisPlugin = ctx.plugin({
        inject: ["sessions", "sessionProjections"],
        apply(child) {
          const store = child.get("sessions")
          const registry = child.get("sessionProjections")
          assert(store instanceof SessionStore)
          assert(registry instanceof SessionProjectionRegistry)
          assert.equal(registry.stateOf(dshSession, "mixed-runtime-user-count"), 2)
          cordisId = store.create().id
        }
      })
      yield* Effect.promise(() => cordisPlugin.await())
      assert(cordisId)
      assert.equal((yield* native.get(cordisId))?.id, cordisId)
      assert.deepEqual((yield* native.list).map(({ id }) => id), [session.id, cordisId])
      yield* Effect.promise(() => cordisPlugin.dispose())
      assert.equal(yield* native.get(cordisId), undefined)

      const child = (yield* launched.root.children).find(({ name }) => name === "workspace-dependencies")
      assert(child)
      yield* Instance.dispose(child)
      assert.deepEqual((yield* tools.list).map(({ name }) => name), ["uppercase"])
      assert.equal(yield* tools.execute("uppercase", { text: "still mounted" }), "STILL MOUNTED")
    })))
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

if (import.meta.main) {
  for (const format of ["toml", "dsh"] as const) {
    await verifyMixedRuntime(format)
    process.stdout.write(`${format} shared tools and session log verified\n`)
  }
}
