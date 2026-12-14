import type { AgentEvent, PendingApproval } from "@etsc/agent-headless"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { runLongLived } from "../../examples/agent-headless/LongLived.ts"
import { runOneShot } from "../../examples/agent-headless/OneShot.ts"

function recorder() {
  const events: Array<AgentEvent> = []
  return {
    events,
    render: (event: AgentEvent) =>
      Effect.sync(() => {
        events.push(event)
      })
  }
}

test("the command drains the final event and the reconnected host completes the same task", async () => {
  const command = recorder()
  const answer = await Effect.runPromise(runOneShot(command.render))
  expect(answer).toBe("Sample suite — 2 passed, 1 failed.")
  expect(command.events.filter((event) => event.kind === "text-delta").map((event) => event.text).join("")).toBe(answer)
  expect(command.events.at(-1)).toMatchObject({ kind: "state-changed", activeTurn: undefined })
  expect(command.events.some((event) => event.kind === "approvals-changed")).toBe(false)

  const windows = recorder()
  const requests: Array<PendingApproval> = []
  const result = await Effect.runPromise(runLongLived(windows.render, (request) =>
    Effect.sync(() => {
      requests.push(request)
      return "allow-once" as const
    })))
  expect(requests).toMatchObject([{ tool: "sample_tests", targets: [{ action: "test", resource: "sample" }] }])
  expect(result.answer).toBe(answer)
  expect(result.followUp).toBe("Previous run — 2 passed, 1 failed.")
  expect(windows.events.filter((event) => event.kind === "tool-started")).toHaveLength(1)
  const ends = windows.events.filter((event) => event.kind === "turn-ended")
  expect(ends).toMatchObject([{ status: "completed" }, { status: "completed" }])
  expect(requests[0]?.turnId).toBe(ends[0]?.turnId)
  expect(ends[0]?.turnId).not.toBe(ends[1]?.turnId)
  expect(windows.events.every((event) => event.sessionId === requests[0]?.sessionId)).toBe(true)
})

test("rejecting the restored request skips execution and preserves the failure for the follow-up", async () => {
  const { events, render } = recorder()
  const result = await Effect.runPromise(runLongLived(render, () => Effect.succeed("reject")))
  expect(events.some((event) => event.kind === "tool-started")).toBe(false)
  expect(events.filter((event) => event.kind === "tool-result")).toMatchObject([{ result: { kind: "failure" } }])
  expect(result.answer).toContain("Approval rejected")
  expect(result.followUp).toContain("Approval rejected")
})
