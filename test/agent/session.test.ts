import { type SessionEvent, SessionManager, TurnId } from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { expect, test } from "bun:test"
import { Effect, Option, Queue, Stream } from "effect"
import { randomUUID } from "node:crypto"
import { join } from "node:path"

test("TOML-mounted sessions keep independent, ordered snapshots", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const sessions = yield* launched.registry.get(SessionManager)
    const first = yield* sessions.create
    const second = yield* sessions.create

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

test("observers receive current session history, committed appends and reverts", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const sessions = yield* launched.registry.get(SessionManager)
    const session = yield* sessions.create
    const observe = session.observeHistory
    if (observe === undefined) throw new Error("Expected native Session history observation")
    const retained = { kind: "user", text: "Keep this" } as const
    yield* session.append(retained)
    const updates = yield* Queue.unbounded<ReadonlyArray<SessionEvent>>()
    yield* observe.pipe(Stream.runForEach((history) => Queue.offer(updates, history)), Effect.forkScoped)
    expect(yield* Queue.take(updates)).toEqual([retained])

    const turnId = TurnId.make(randomUUID())
    const discarded = { kind: "user", text: "Discard this" } as const
    yield* session.append({ kind: "turn-started", turnId })
    yield* session.append(discarded)
    yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
    expect(yield* Queue.take(updates)).toEqual([retained])
    expect(yield* Queue.take(updates)).toEqual([retained, discarded])
    expect(yield* Queue.take(updates)).toEqual([retained, discarded])
    expect(yield* Stream.runHead(observe)).toEqual(Option.some([retained, discarded]))

    const records = yield* session.records
    expect(yield* session.revertBefore(TurnId.make(randomUUID())).pipe(Effect.flip)).toMatchObject({
      _tag: "SessionError"
    })
    yield* session.revertBefore(turnId)
    expect(yield* Queue.take(updates)).toEqual([retained])
    expect(yield* session.records).toEqual(records)
    expect(yield* Stream.runHead(observe)).toEqual(Option.some([retained]))
  })))
})

test("reverting creates a new history segment and preserves every original record", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const sessions = yield* launched.registry.get(SessionManager)
    const session = yield* sessions.create
    const addTurn = Effect.fnUntraced(function*(text: string) {
      const turnId = TurnId.make(randomUUID())
      yield* session.append({ kind: "turn-started", turnId })
      yield* session.append({ kind: "user", text })
      yield* session.append({ kind: "assistant", text: `Reply ${text}` })
      yield* session.append({ kind: "turn-ended", turnId, status: "completed" })
      return turnId
    })
    const a = yield* addTurn("A")
    const b = yield* addTurn("B")
    const before = yield* session.historyState
    const original = yield* session.records
    expect(yield* session.revertBefore(a).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })
    expect(yield* session.turns.withPermit(session.revertBefore(b)).pipe(Effect.flip)).toMatchObject({
      _tag: "SessionError"
    })
    expect(yield* session.historyState).toEqual(before)

    yield* session.revertBefore(b)
    const after = yield* session.historyState
    expect(after.currentSegmentId).not.toBe(before.currentSegmentId)
    expect(after.segments.get(after.currentSegmentId)).toMatchObject({
      base: { segmentId: before.currentSegmentId, beforeSeq: 4 },
      records: []
    })
    expect(yield* session.currentRecords).toEqual(original.slice(0, 4))
    expect(yield* session.records).toEqual(original)
    expect(yield* session.revertBefore(b).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })

    const c = yield* addTurn("C")
    expect(yield* session.history).toEqual([
      { kind: "user", text: "A" },
      { kind: "assistant", text: "Reply A" },
      { kind: "user", text: "C" },
      { kind: "assistant", text: "Reply C" }
    ])
    yield* session.revertBefore(c)
    yield* session.revertBefore(a)
    expect(yield* session.currentRecords).toEqual([])
    yield* addTurn("D")
    expect(yield* session.history).toEqual([{ kind: "user", text: "D" }, { kind: "assistant", text: "Reply D" }])
    const all = yield* session.records
    expect(all.slice(0, original.length)).toEqual([...original])
    expect(all.map(({ seq }) => seq)).toEqual(Array.from({ length: 16 }, (_, index) => index))
    expect((yield* session.currentRecords).map(({ seq }) => seq)).toEqual([12, 13, 14, 15])
    const snapshot = yield* session.historyState
    expect(snapshot.segments.size).toBe(4)
    const record = snapshot.segments.get(before.currentSegmentId)?.records[1]
    if (record !== undefined) Object.assign(record, { data: { kind: "user", text: "changed" } })
    expect(yield* session.records).toEqual(all)
  })))
})

test("reverting malformed turn records fails without switching history segments", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const { launched } = yield* boot({ profileDir: join(import.meta.dir, "profile") })
    const sessions = yield* launched.registry.get(SessionManager)
    const session = yield* sessions.create
    const turnId = TurnId.make(randomUUID())
    yield* session.append({ kind: "turn-started", turnId })
    yield* session.appendEvent("plugin:etsc/session-event", { kind: "turn-ended", turnId })
    const before = yield* session.historyState

    expect(yield* session.revertBefore(turnId).pipe(Effect.flip)).toMatchObject({ _tag: "SessionError" })
    expect(yield* session.historyState).toEqual(before)
  })))
})
