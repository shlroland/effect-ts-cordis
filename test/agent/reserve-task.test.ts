import { expect, test } from "bun:test"
import { Effect } from "effect"
import { reserveTask } from "../../examples/long-task/ReserveTask.ts"

for (
  const [summaryWindow, logCost, counts] of [
    [32768, 1206, [2, 2, 2]],
    [4096, 1206, [6, 6, 8]],
    [4096, undefined, [3, 9, 11]]
  ] as const
) {
  test(
    `input reserve keeps evidence across a ${summaryWindow} summary window with log cost ${logCost ?? "unknown"}`,
    async () => {
      const calls = []
      for (const factor of [1, 1.25, 1.5] as const) {
        const row = await Effect.runPromise(reserveTask(factor, summaryWindow, logCost))
        expect(row).toMatchObject({ success: true, evidence: true, requests: 21, usedPrefix: logCost !== undefined })
        expect(row.over).toBe(logCost === undefined ? undefined : 0)
        if (summaryWindow === 4096) {
          expect(row.merges).toBe(row.commits)
          expect(row.chunks).toBeGreaterThan(0)
          expect(row.chunks + row.merges).toBe(row.summaries)
        } else {
          expect(row.commits).toBe(row.summaries)
          expect(row.chunks + row.merges).toBe(0)
        }
        calls.push(row.summaries)
      }
      expect(calls).toEqual([...counts])
    },
    15000
  )
}
