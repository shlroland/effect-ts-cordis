import { expect, test } from "bun:test"
import { Effect } from "effect"
import { factors } from "../../examples/long-task/Reserve.ts"
import { reserveTask } from "../../examples/long-task/ReserveTask.ts"

// Each pair records summary requests and committed summaries for one reserve factor.
for (
  const [summaryWindow, logCost, counts] of [
    [32768, undefined, [[1, 1], [3, 3], [3, 3]]],
    [32768, 1206, [[2, 2], [2, 2], [2, 2]]],
    [32768, 1500, [[2, 2], [2, 2], [4, 4]]],
    [4096, undefined, [[3, 1], [9, 3], [11, 3]]],
    [4096, 1206, [[6, 2], [6, 2], [8, 2]]],
    [4096, 1500, [[7, 2], [8, 2], [12, 4]]]
  ] as const
) {
  test(
    `input reserve keeps evidence across a ${summaryWindow} summary window with log cost ${logCost ?? "unknown"}`,
    async () => {
      const actual: Array<readonly [summaries: number, commits: number]> = []
      for (const factor of factors) {
        const row = await Effect.runPromise(reserveTask(factor, summaryWindow, logCost))
        expect(row).toMatchObject({
          success: true,
          evidence: true,
          requests: 21,
          usedPrefix: logCost !== undefined,
          toolsStarted: 21,
          toolsSucceeded: 20,
          toolsFailed: 1,
          edits: 1
        })
        expect(row.over).toBe(logCost === undefined ? undefined : 0)
        if (summaryWindow === 4096) {
          expect(row.merges).toBe(row.commits)
          expect(row.chunks).toBeGreaterThan(0)
          expect(row.chunks + row.merges).toBe(row.summaries)
        } else {
          expect(row.commits).toBe(row.summaries)
          expect(row.chunks + row.merges).toBe(0)
        }
        actual.push([row.summaries, row.commits])
      }
      expect(actual).toEqual([...counts])
    },
    15000
  )
}
