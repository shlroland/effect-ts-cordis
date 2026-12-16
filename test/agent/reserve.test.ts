import { expect, test } from "bun:test"
import { Effect } from "effect"
import { projectedInput } from "../../examples/long-task/Capacity.ts"
import { observations, readC5, sweep } from "../../examples/long-task/Reserve.ts"

test("input reserve rounds once and never scales the verified prefix", () => {
  expect(projectedInput(5562, 860, 1)).toBe(6422)
  expect(projectedInput(5562, 860, 1.25)).toBe(6637)
  expect(projectedInput(5562, 0, 1.5)).toBe(5562)
  expect(projectedInput(0, 3, 1.5)).toBe(5)
})

test("C7 compares the same requests and capacities without counting the common C5 prefix twice", async () => {
  const report = await Effect.runPromise(sweep(await readC5(""), await readC5("-recheck")))
  expect(report).toMatchObject({ shared: 12, samples: 50, windows: 32 })
  expect(report.results.filter((row) => row.phase === "all")).toEqual([
    { factor: 1, phase: "all", over: 724, fits: 876, missed: 142, withoutWarning: 102, premature: 0 },
    { factor: 1.25, phase: "all", over: 724, fits: 876, missed: 54, withoutWarning: 17, premature: 3 },
    { factor: 1.5, phase: "all", over: 724, fits: 876, missed: 1, withoutWarning: 0, premature: 40 }
  ])
  const phases = report.results.filter((row) => row.factor === 1.25 && row.phase !== "all")
  expect(phases.map(({ phase, missed, withoutWarning, premature }) => [phase, missed, withoutWarning, premature]))
    .toEqual([["first", 6, 2, 1], ["increment", 6, 0, 0], ["summary", 10, 10, 1], ["after-summary", 32, 5, 1]])
})

test("a missing input or a prefix larger than the total invalidates the comparison", async () => {
  const header = "request,status,kind,source,full,estimate,input,measured\n"
  for (const row of ["1,200,main,estimated,305,305,,0", "1,200,main,hybrid,305,305,532,306"]) {
    const error = await Effect.runPromise(Effect.flip(observations(header + row, header)))
    expect(error._tag).toBe("CapacityError")
  }
})
