import { AgentLoop, contextMessagesPlugin, Llm, Model, SessionManager, Tools } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Plugin } from "@etsc/core"
import { Workspace, workspaceInstructionsPlugin, workspacePlugin } from "@etsc/workspace-tools"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { LanguageModel } from "effect/ai"
import { join } from "node:path"
import { layer } from "../../packages/loader/src/Live.ts"
import { modelStream } from "../agent/model-stream.ts"
import { awaitProfile } from "./profile.ts"

test("one profile supplies the workspace to every tool and instructions to the first model request", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const parent = yield* fs.makeTempDirectoryScoped()
      const root = join(parent, "repo")
      const cwd = join(root, "app")
      const profileDir = join(parent, "profile")
      yield* fs.makeDirectory(join(cwd, "nested"), { recursive: true })
      yield* fs.makeDirectory(join(root, ".cursor", "rules", "project"), { recursive: true })
      yield* fs.makeDirectory(join(root, ".github"))
      yield* fs.makeDirectory(profileDir)
      yield* fs.writeFileString(join(root, ".git"), "gitdir: ../checkout/worktrees/demo\n")
      yield* fs.writeFileString(join(parent, "AGENTS.md"), "Outside the workspace.")
      yield* fs.writeFileString(join(root, "AGENTS.md"), "Root convention.")
      yield* fs.symlink("AGENTS.md", join(root, "duplicate.md"))
      yield* fs.writeFileString(join(root, "CLAUDE.md"), "Shadowed convention.")
      yield* fs.writeFileString(join(cwd, "CLAUDE.md"), "Application convention.")
      yield* fs.writeFileString(join(cwd, "nested", "AGENTS.md"), "Nested convention.")
      yield* fs.writeFileString(
        join(root, ".cursor", "rules", "project", "always.mdc"),
        "\uFEFF---\r\nalwaysApply: true\r\n---\r\nCursor convention."
      )
      yield* fs.writeFileString(
        join(root, ".cursor", "rules", "scoped.mdc"),
        "---\nglobs: '**/*.ts'\nalwaysApply: false\n---\nScoped convention."
      )
      yield* fs.writeFileString(join(root, "GEMINI.md"), "Gemini convention.")
      yield* fs.writeFileString(join(root, ".github", "copilot-instructions.md"), "Copilot convention.")
      yield* fs.writeFileString(join(cwd, "note.txt"), "needle\n")
      yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
      const rgPath = join(parent, "test-rg")
      yield* fs.writeFileString(
        rgPath,
        `#!/bin/sh
[ -f note.txt ] || exit 2
printf '%s\n' '{"type":"match","data":{"path":{"text":"note.txt"},"lines":{"text":"needle\\n"},"line_number":1,"submatches":[{"start":0}]}}'
`
      )
      yield* fs.chmod(rgPath, 0o755)
      yield* fs.writeFileString(
        join(profileDir, "profile.toml"),
        `
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"
config = { systemPrompt = "Runtime instructions." }

[[plugins]]
id = "session-persistence"
name = "@etsc/session-persistence"

[[plugins]]
id = "workspace"
name = "@etsc/workspace-tools/workspace"
config = { cwd = ${JSON.stringify(cwd)} }

[[plugins]]
id = "instructions"
name = "@etsc/workspace-tools/instructions"
config = { instructions = ["GEMINI.md", ".github/copilot-instructions.md", "duplicate.md"] }

[[plugins]]
id = "files"
name = "@etsc/workspace-tools"

[[plugins]]
id = "shell"
name = "@etsc/workspace-tools/shell"

[[plugins]]
id = "search"
name = "@etsc/workspace-tools/search"
config = { rgPath = ${JSON.stringify(rgPath)} }
`
      )
      const { launched } = yield* boot({
        profileDir,
        installAnchor: join(import.meta.dir, "../../packages/workspace-tools/package.json")
      })
      yield* awaitProfile(launched.root)
      const workspace = yield* launched.registry.get(Workspace)
      expect(workspace).toEqual({ cwd: yield* fs.realPath(cwd), root: yield* fs.realPath(root) })
      const tools = yield* launched.registry.get(Tools)
      const llm = yield* launched.registry.get(Llm)
      const loop = yield* launched.registry.get(AgentLoop)
      const session = yield* (yield* launched.registry.get(SessionManager)).create
      const model = yield* LanguageModel.make({
        generateText: () => Effect.die("Expected a streaming request"),
        streamText: ({ prompt, tools }) =>
          modelStream(Effect.sync(() => {
            expect(tools.map(({ name }) => name).sort()).toEqual(["edit", "read", "search", "shell", "write"])
            expect(prompt.content[0]).toMatchObject({ role: "system", content: "Runtime instructions." })
            expect(prompt.content).toHaveLength(2)
            expect(prompt.content[1]).toMatchObject({
              role: "user",
              content: [
                { text: "Inspect the project." },
                {
                  text: [
                    "<context>\n## Project instructions from \"AGENTS.md\"",
                    "Root convention.",
                    "## Project instructions from \"app/CLAUDE.md\"",
                    "Application convention.",
                    "## Project instructions from \".cursor/rules/project/always.mdc\"",
                    "Cursor convention.",
                    "## Project instructions from \"GEMINI.md\"",
                    "Gemini convention.",
                    "## Project instructions from \".github/copilot-instructions.md\"",
                    "Copilot convention.\n</context>"
                  ].join("\n\n")
                }
              ]
            })
            return [{ type: "text-delta", id: "reply", delta: "Ready." }]
          }))
      })
      const ref = Model.make({ providerId: "test", id: "test" })
      yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
      expect(yield* loop.runTurn({ session, model: ref, text: "Inspect the project." })).toBe(
        "Ready."
      )

      expect(yield* tools.execute("search", { pattern: "needle" })).toEqual({
        matches: [{ path: join(workspace.cwd, "note.txt"), line: 1, text: "needle" }],
        truncated: false
      })
      yield* tools.execute("write", { path: "new.txt", content: "old" })
      yield* tools.execute("edit", { path: "new.txt", oldText: "old", newText: "updated" })
      expect(yield* tools.execute("read", { path: "new.txt" })).toMatchObject({
        path: join(workspace.cwd, "new.txt"),
        content: "updated"
      })
      expect(yield* tools.execute("shell", { command: "cat new.txt" })).toMatchObject({
        output: "updated",
        exitCode: 0
      })
    })).pipe(Effect.provide(layer))
  ))

test("workspace instructions support plain directories and reject an oversized instruction file", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const cwd = yield* fs.makeTempDirectoryScoped()
      const { registry } = yield* App.launch(workspacePlugin({ cwd }))
      const directory = yield* fs.realPath(cwd)
      expect(yield* registry.get(Workspace)).toEqual({ cwd: directory, root: directory })

      yield* fs.writeFileString(join(cwd, "AGENTS.md"), "text larger than the budget")
      const graph = Plugin.mergeAll(
        workspacePlugin({ cwd }),
        contextMessagesPlugin(),
        workspaceInstructionsPlugin({ maxFileBytes: 4 })
      )
      const error = yield* Effect.flip(App.launch(graph))
      expect(error).toMatchObject({ _tag: "ChildFailed", status: "Failed" })
    })).pipe(Effect.provide(layer))
  ))
