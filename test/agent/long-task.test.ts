import { expect, test } from "bun:test"
import { Effect } from "effect"
import { runOffline } from "../../examples/long-task/Offline.ts"
import { steering, task } from "../../examples/long-task/Task.ts"

test("intra-turn summaries retain evidence from the middle of the first result", async () => {
  const raw = await Effect.runPromise(runOffline({ mode: "original" }))
  expect(raw.report).toMatchObject({ outcome: "completed", success: true, edits: 1, commits: 0 })
  const previews = await Effect.runPromise(runOffline({ mode: "previews" }))
  expect(previews.report).toMatchObject({
    outcome: "incomplete",
    checks: { evidence: false },
    success: false,
    edits: 1,
    commits: 0
  })
  const run = await Effect.runPromise(runOffline({ mode: "compact" }))
  expect(run.report).toMatchObject({ outcome: "completed", success: true, edits: 1 })
  expect(run.report.tools).toEqual({
    queued: 21,
    invalid: 0,
    unknown: 0,
    started: 21,
    succeeded: 20,
    failed: 1,
    edits: 1,
    duplicateEdits: 0,
    longestFailureRun: 1
  })
  expect(run.report.commits).toBeGreaterThan(0)
  expect(run.report.summaries).toBe(run.report.commits)
  expect(run.actions).toEqual(raw.actions)
  expect(run.actions.slice(0, 5)).toEqual(["build-0.log", "config.ts", "failed", "edit", "passed"])
  expect(run.reply).toContain(run.ticket)
  const inputs = run.prompts.map((prompt) => JSON.stringify(prompt))
  const firstRead = inputs.findIndex((input) => input.includes(run.ticket))
  expect(firstRead).toBeGreaterThan(0)
  for (const input of inputs.slice(firstRead)) expect(input).toContain(run.ticket)
  for (const [step, input] of inputs.entries()) {
    expect(input.split(task)).toHaveLength(2)
    expect(input.split(steering)).toHaveLength(step ? 2 : 1)
    expect(input.split("只许修改 config.ts")).toHaveLength(2)
    if (input.includes("<history-summary>")) expect(input.split(run.ticket)).toHaveLength(2)
    const latest = run.prompts[step]!.content.findLast((m) => m.role === "tool")
    if (latest?.role === "tool") expect(JSON.stringify(latest)).not.toContain("omitted")
  }
})

test("the grader rejects lost evidence and distinguishes a step limit from completion", async () => {
  const omitted = await Effect.runPromise(runOffline({ mode: "compact", omit: true }))
  expect(omitted.report).toMatchObject({
    outcome: "incomplete",
    success: false,
    checks: { files: true, evidence: false }
  })
  expect(omitted.reply).toBe("Missing evidence")
  const limited = await Effect.runPromise(runOffline({ mode: "compact", maxSteps: 3 }))
  expect(limited.report).toMatchObject({
    outcome: "Turn reached its 3-step limit",
    success: false,
    requests: 3,
    edits: 0
  })
  expect(limited.actions).not.toContain("passed")
})
