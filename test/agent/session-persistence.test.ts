import { Agents, Llm, SessionId, SessionManager, SessionPersistence, TurnId } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { layer } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Effect, FileSystem, Stream } from "effect"
import { LanguageModel } from "effect/ai"
import { randomUUID } from "node:crypto"
import { join } from "node:path"

const installAnchor = join(import.meta.dir, "profile", "package.json")

const makeProfile = Effect.fnUntraced(function*(compression: "none" | "zstd") {
  const fs = yield* FileSystem.FileSystem
  const profileDir = yield* fs.makeTempDirectoryScoped()
  const root = join(profileDir, "sessions")
  yield* fs.writeFileString(join(profileDir, "package.json"), "{}")
  yield* fs.writeFileString(
    join(profileDir, "profile.toml"),
    `
[[plugins]]
id = "runtime"
name = "@etsc/agent-runtime"
[plugins.config.sessionPersistence]
root = ${JSON.stringify(root)}
${compression === "none" ? "compression = \"none\"" : ""}
`
  )
  return { profile: { profileDir, installAnchor }, root }
})

for (const compression of ["none", "zstd"] as const) {
  test(`profile restores a reverted ${compression} session and continues through AgentLoop`, async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const { profile, root } = yield* makeProfile(compression)
        const saved = yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const manager = yield* launched.registry.get(SessionManager)
          const persistence = yield* launched.registry.get(SessionPersistence)
          const session = yield* manager.create
          const id = SessionId.make(session.id)
          expect(yield* persistence.list).toEqual([id])
          expect(yield* persistence.open(id).pipe(Effect.flip)).toMatchObject({
            message: expect.stringContaining("already")
          })
          yield* session.append({ kind: "user", text: "A" })
          const b = TurnId.make(randomUUID())
          yield* session.append({ kind: "turn-started", turnId: b })
          yield* session.append({ kind: "user", text: "B" })
          yield* session.append({ kind: "turn-ended", turnId: b, status: "completed" })
          yield* session.revertBefore(b)
          return { id, records: yield* session.records }
        }))
        const filename = join(root, `${saved.id}.jsonl${compression === "zstd" ? ".zstd" : ""}`)
        const valid = yield* fs.readFile(filename)
        const tail = compression === "zstd"
          ? Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd)
          : new TextEncoder().encode("[{\"kind\"")
        yield* fs.writeFile(filename, Buffer.concat([valid, tail]))
        yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const agents = yield* launched.registry.get(Agents)
          const llm = yield* launched.registry.get(Llm)
          const model = yield* LanguageModel.make({
            generateText: ({ prompt }) =>
              Effect.sync(() => {
                expect(prompt.content).toMatchObject([
                  { role: "user", content: [{ text: "A" }] },
                  { role: "user", content: [{ text: "C" }] }
                ])
                expect(prompt.content).toHaveLength(2)
                return [{ type: "text", text: "Done" }]
              }),
            streamText: () => Stream.empty
          })
          yield* llm.registerProvider("test", () => Effect.succeed(model))
          const agent = yield* agents.create({ provider: "test", model: "test", sessionId: saved.id })
          expect(yield* agent.session.records).toEqual(saved.records)
          expect(yield* fs.readFile(filename)).toEqual(valid)
          expect(yield* agent.send("C")).toBe("Done")
        }))
        const damaged = yield* fs.readFile(filename)
        const index = damaged.length - 2
        damaged[index] = damaged[index]! ^ 1
        yield* fs.writeFile(filename, damaged)
        yield* Effect.scoped(Effect.gen(function*() {
          const { launched } = yield* boot(profile)
          const manager = yield* launched.registry.get(SessionManager)
          expect(yield* manager.resume(saved.id).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })
          expect(yield* fs.readFile(filename)).toEqual(damaged)
        }))
      })).pipe(Effect.provide(layer))
    )
  })
}

test("resuming after process exit settles a pending tool call once", async () => {
  await Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const { profile } = yield* makeProfile("zstd")
      const id = yield* Effect.promise(async () => {
        const command = Bun.spawn([
          process.execPath,
          "-e",
          `
import { SessionManager, TurnId } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
  const { launched } = yield* boot(${JSON.stringify(profile)})
  const manager = yield* launched.registry.get(SessionManager)
  const session = yield* manager.create
  yield* session.append({ kind: "turn-started", turnId: TurnId.make(randomUUID()) })
  yield* session.append({ kind: "user", text: "Run the tool" })
  yield* session.append({ kind: "assistant", text: "", calls: [{ id: "call", name: "test-tool", input: null }] })
  console.log(session.id)
  process.exit(23)
})))
`
        ], { stdout: "pipe", stderr: "inherit" })
        const [code, output] = await Promise.all([command.exited, command.stdout.text()])
        expect(code).toBe(23)
        return output.trim()
      })
      const resume = Effect.scoped(Effect.gen(function*() {
        const { launched } = yield* boot(profile)
        const manager = yield* launched.registry.get(SessionManager)
        const session = yield* manager.resume(id)
        return yield* session.records
      }))
      const records = yield* resume
      expect(records.slice(-2).map(({ data }) => data)).toMatchObject([
        { kind: "tool-result", id: "call", result: { kind: "failure", message: expect.stringContaining("unknown") } },
        { kind: "turn-ended", status: "interrupted" }
      ])
      expect(yield* resume).toEqual(records)
    })).pipe(Effect.provide(layer))
  )
})
