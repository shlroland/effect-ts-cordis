import { type SessionEvent, TurnId } from "@etsc/agent-runtime"
import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { scanBoundaries } from "../../packages/agent-runtime/src/CompactionBoundaries.ts"

const turnId = TurnId.make(randomUUID())
const begin = { kind: "turn-started", turnId } as const
const user = { kind: "user", text: "Task" } as const
const assistant = { kind: "assistant", text: "Done" } as const
const call = (id: string) => ({ id, name: "read", input: {} })
const queued = (id: string) => ({ kind: "tool-queued", ...call(id) } as const)
const started = (id: string) => ({ kind: "tool-started", id } as const)
const result = (
  id: string
) => ({ kind: "tool-result", id, name: "read", result: { kind: "success", value: id } } as const)
const legacy = { ...assistant, calls: [call("a"), call("b")] }
const scan = (...events: Array<SessionEvent>) => scanBoundaries(events.map((event, seq) => ({ seq, event })))

test("streaming and legacy parallel calls settle at their last record, with IDs scoped to the step", () => {
  const native = [queued("a"), started("a"), queued("b"), started("b"), result("b"), result("a"), assistant]
  const history = [begin, user, ...native, legacy, result("b"), result("a"), user, assistant]
  expect(scan(...history).steps).toEqual([
    { turnId, turnStartSeq: 0, step: 1, coversThrough: 8 },
    { turnId, turnStartSeq: 0, step: 2, coversThrough: 11 }
  ])
  expect(scan(...history, { kind: "turn-ended", turnId, status: "completed" })).toMatchObject({
    steps: [],
    turns: [14]
  })
})

test("the latest group and unfinished, interrupted or malformed steps are never candidates", () => {
  const bad: Array<Array<SessionEvent>> = [
    [queued("a")],
    [queued("a"), started("a")],
    [queued("a"), started("a"), result("a")],
    [queued("a"), queued("a"), assistant],
    [legacy, result("a")],
    [legacy, result("a"), result("a"), result("b"), assistant],
    [legacy, result("a"), { ...result("b"), name: "other" }, assistant],
    [legacy, result("a"), assistant, result("b")],
    [{ ...assistant, interrupted: true }, assistant],
    [{ kind: "assistant-incomplete", text: "", content: [], reason: "failed" }, assistant]
  ]
  expect(scan(begin, user, assistant).steps).toEqual([])
  for (const tail of bad) expect(scan(begin, user, assistant, assistant, ...tail).steps).toEqual([])
})

test("a failed tool is settled, an unpaired call cannot close a turn", () => {
  const denied = { ...result("a"), result: { kind: "failure", message: "denied" } } as const
  expect(scan(begin, user, queued("a"), denied, assistant, assistant).steps).toHaveLength(1)
  expect(scan(begin, user, legacy, result("a"), { kind: "turn-ended", turnId, status: "failed" }).turns).toEqual([])
})
