import { type SessionEvent, Sessions } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"

test("TOML-mounted sessions keep independent, ordered snapshots", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const sessions = yield* launched.registry.get(Sessions)
    const first = yield* sessions.open
    const second = yield* sessions.open

    const input = { text: "hello" }
    yield* first.append({ kind: "user", text: "try this" })
    yield* first.append({ kind: "tool-call", name: "echo", input })
    input.text = "changed by caller"
    const snapshot = yield* first.history
    const expected: ReadonlyArray<SessionEvent> = [
      { kind: "user", text: "try this" },
      { kind: "tool-call", name: "echo", input: { text: "hello" } }
    ]
    expect(snapshot).toEqual(expected)
    const call = snapshot[1]
    if (call?.kind === "tool-call") Object.assign(call, { name: "changed by reader" })
    expect(yield* first.history).toEqual(expected)
    expect(yield* second.history).toEqual([])
  })))
})
