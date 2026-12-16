import { expect, test } from "bun:test"
import { analyze, readTrace } from "../../examples/long-task/Analyze.ts"

const header = "request,status,kind,source,full,estimate,input,output,ms"

test("missing usage and local refusals are separate from a measured zero", () => {
  const trace = readTrace(
    [
      header,
      "1,200,main,estimated,102,102,,1,1",
      "2,local,main,estimated,200,200,,,",
      "3,200,main,hybrid,220,110,0,1,1"
    ].join("\n")
  )
  expect(trace).toMatchObject({ missing: 1, local: 1 })
  expect(analyze(trace.samples).stats).toMatchObject({ n: 1, input: 0, estimated: 110, biasPct: null, mae: 110 })
  expect(analyze(trace.samples, 3).stats).toMatchObject({ n: 0, skipped: 1, mae: null })
})

test("rescaling changes only the unmeasured suffix and ignores intervening summaries", () => {
  const { samples } = readTrace(
    [
      header,
      "1,200,main,estimated,300,300,100,1,1",
      "2,200,summary,estimated,30,30,12,1,1",
      "3,200,main,hybrid,341,141,120,1,1",
      "4,200,main,hybrid,500,122,130,1,1"
    ].join("\n")
  )
  const result = analyze(samples, 4)
  expect(result.errors).toEqual([
    { request: 1, error: -25, absolute: 25 },
    { request: 2, error: -4, absolute: 4 },
    { request: 3, error: -9, absolute: 9 }
  ])
  expect(result.stats).toMatchObject({ under: 3, maxUnder: 25, skipped: 1 })
})

test("published traces reproduce the main request bias and reveal underestimates hidden by totals", async () => {
  for (const [suffix, biasPct, under] of [["", 36.24, 8], ["-c44", 58, 18]] as const) {
    const csv = await Bun.file(new URL(`../../docs/long-task-deepseek-flash${suffix}.csv`, import.meta.url)).text()
    const trace = readTrace(csv)
    const main = trace.samples.filter((row) => row.kind === "main")
    expect(analyze(main).stats).toMatchObject({ biasPct, under: 0 })
    expect(analyze(main, 4).stats).toMatchObject({ under, skipped: 0 })
  }
})

test("the six matching log increments explain the same absolute error in both runs", async () => {
  const load = async (suffix: string) =>
    readTrace(await Bun.file(new URL(`../../docs/long-task-deepseek-flash${suffix}.csv`, import.meta.url)).text())
      .samples
  const earlier = (await load("")).filter((row) => row.kind === "main" && row.request >= 21)
  const later = (await load("-c44")).filter((row) => row.request >= 6 && row.request <= 11)
  const errors = (rows: typeof later) => analyze(rows).errors.map((row) => row.error)
  expect(errors(earlier)).toEqual([2743, 2759, 2768, 2773, 2776, 2776])
  expect(errors(later)).toEqual(errors(earlier))
  const logs = (await load("-c44")).filter((row) => row.source === "hybrid" && row.request >= 6)
  expect(analyze(logs).stats).toMatchObject({ n: 14, estimated: 120834, input: 81635 })
})
