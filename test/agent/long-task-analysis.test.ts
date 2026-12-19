import { expect, test } from "bun:test"
import { Effect } from "effect"
import { analyze, readTrace } from "../../examples/long-task/Analyze.ts"
import { runOffline } from "../../examples/long-task/Offline.ts"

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

test("raw log bytes alone exceed the entire measured input growth in all 14 C4.4 log increments", async () => {
  const csv = await Bun.file(new URL("../../docs/long-task-deepseek-flash-c44.csv", import.meta.url)).text()
  const main = readTrace(csv).samples.filter((row) => row.kind === "main")
  const { prompts } = await Effect.runPromise(runOffline({ mode: "original" }))
  expect(prompts).toHaveLength(main.length)
  const totals = { reads: 0, body: 0, escaping: 0, other: 0, input: 0 }
  for (const [index, row] of main.entries()) {
    // The offline task follows the same main steps. The first request after each summary has no shared prefix.
    if (row.request < 6 || row.source !== "hybrid") continue
    const message = prompts[index]?.content.at(-1)
    const part = message?.role === "tool" ? message.content.at(-1) : undefined
    if (part?.type !== "tool-result" || typeof part.result !== "string" || row.prefix === undefined) {
      throw new Error(`Missing log or measured prefix for request ${row.request}`)
    }
    expect(part.result).toEndWith(`inspected=${index - 4}`)
    const body = Buffer.byteLength(part.result)
    const escaping = Buffer.byteLength(JSON.stringify(part.result)) - 2 - body
    const other = row.estimate - row.prefix - body - escaping
    const input = row.input - row.prefix
    expect(body).toBeGreaterThan(input)
    if (row.request === 11) {
      expect({ body, escaping, other, input }).toEqual({ body: 3329, escaping: 64, other: 589, input: 1206 })
    }
    totals.reads++
    totals.body += body
    totals.escaping += escaping
    totals.other += other
    totals.input += input
  }
  expect(totals).toEqual({ reads: 14, body: 46988, escaping: 896, other: 8252, input: 16937 })
})

test("the previous increment predicts similar logs but fails at the check-to-read transition", async () => {
  const csv = await Bun.file(new URL("../../docs/long-task-deepseek-flash-c44.csv", import.meta.url)).text()
  const main = readTrace(csv).samples.filter((row) => row.kind === "main")
  const errors = []
  let previous: { bytes: number; tokens: number } | undefined
  for (const row of main) {
    if (row.source !== "hybrid" || row.prefix === undefined) {
      previous = undefined
      continue
    }
    const bytes = row.estimate - row.prefix
    const tokens = row.input - row.prefix
    if (previous && row.request >= 6) {
      const scaled = Math.ceil(previous.tokens * bytes / previous.bytes)
      errors.push([row.request, scaled - tokens, previous.tokens - tokens])
    }
    previous = { bytes, tokens }
  }
  expect(errors).toEqual([
    [6, -975, -1172],
    [7, 5, 0],
    [8, 3, 0],
    [9, 2, 0],
    [10, 1, 0],
    [11, 0, 0],
    [15, 0, 0],
    [16, 20, 0],
    [17, 0, 0],
    [18, -2, -4],
    [19, -3, -5],
    [23, -2, -4]
  ])
})

test("C5 uses recorded prefixes and never divides token estimates a second time", async () => {
  for (
    const [suffix, summaries, hybrid, input, estimated, maxUnder] of [
      ["-c5", 8, 11, 166641, 134268, 3683],
      ["-c5-recheck", 2, 17, 145062, 134955, 2350]
    ] as const
  ) {
    const csv = await Bun.file(new URL(`../../docs/long-task-deepseek-flash${suffix}.csv`, import.meta.url)).text()
    const trace = readTrace(csv)
    expect(trace).toMatchObject({ unit: "tokens", missing: 0, local: 0 })
    const main = trace.samples.filter((row) => row.kind === "main")
    expect(trace.samples.filter((row) => row.kind === "summary")).toHaveLength(summaries)
    expect(main.filter((row) => row.source === "hybrid")).toHaveLength(hybrid)
    for (const [index, row] of main.entries()) {
      expect(row.prefix).toBe(row.source === "hybrid" ? main[index - 1]?.input : 0)
      expect(row.input).toBeLessThanOrEqual(13516)
    }
    expect(analyze(main).stats).toMatchObject({ n: 20, input, estimated, maxUnder })
    expect(analyze(main, 4).stats).toMatchObject({ n: 0, skipped: 20 })
  }
})
