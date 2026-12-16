import { Console, Effect } from "effect"

// The two published traces contain only numbers and unquoted enum values.
interface Sample {
  request: number
  kind: "main" | "summary"
  source: "estimated" | "hybrid"
  full: number
  estimate: number
  input: number
  prefix?: number
}

function count(text: string | undefined) {
  if (!text || !/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("Invalid trace count")
  return Number(text)
}

export function readTrace(csv: string) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/)
  if (!header?.startsWith("request,status,kind,source,full,estimate,input,")) throw new Error("Unknown trace format")
  const samples: Array<Sample> = []
  let missing = 0
  let local = 0
  let previous: Sample | undefined
  for (const line of lines) {
    const [id, status, kind, source, full, estimate, input] = line.split(",")
    if (status === "local") {
      local++
      continue
    }
    if (kind !== "main" && kind !== "summary") throw new Error("Invalid request kind")
    if (source !== "estimated" && source !== "hybrid") throw new Error("Invalid estimate source")
    if (input === "" || input === undefined) {
      missing++
      if (kind === "main") previous = undefined
      continue
    }
    const sample: Sample = {
      request: count(id),
      kind,
      source,
      full: count(full),
      estimate: count(estimate),
      input: count(input)
    }
    // These are sequential, single-session traces. Only infer a prefix when the byte deltas agree.
    if (source === "estimated") sample.prefix = 0
    else if (
      kind === "main" && previous && previous.input > 0 && sample.full >= previous.full &&
      sample.estimate - previous.input === sample.full - previous.full
    ) {
      sample.prefix = previous.input
    }
    if (kind === "main") previous = sample
    samples.push(sample)
  }
  return { samples, missing, local }
}

type Estimate = "full" | "current" | 3 | 4

export function analyze(samples: ReadonlyArray<Sample>, method: Estimate = "current") {
  const errors = []
  let input = 0
  let estimated = 0
  let absolute = 0
  let under = 0
  let maxUnder = 0
  let maxOver = 0
  for (const sample of samples) {
    let value = sample.estimate
    if (method === "full") value = sample.full
    if (typeof method === "number") {
      if (sample.prefix === undefined) continue
      value = sample.prefix + Math.ceil((sample.estimate - sample.prefix) / method)
    }
    const error = value - sample.input
    input += sample.input
    estimated += value
    absolute += Math.abs(error)
    if (error < 0) under++
    maxUnder = Math.max(maxUnder, -error)
    maxOver = Math.max(maxOver, error)
    errors.push({ request: sample.request, error, absolute: Math.abs(error) })
  }
  return {
    stats: {
      method,
      n: errors.length,
      skipped: samples.length - errors.length,
      input,
      estimated,
      biasPct: input ? Number((100 * (estimated - input) / input).toFixed(2)) : null,
      mae: errors.length ? Number((absolute / errors.length).toFixed(1)) : null,
      under,
      maxUnder,
      maxOver
    },
    errors
  }
}

if (import.meta.main) {
  await Effect.runPromise(Effect.gen(function*() {
    for (const file of ["long-task-deepseek-flash.csv", "long-task-deepseek-flash-c44.csv"]) {
      const trace = readTrace(
        yield* Effect.promise(() => Bun.file(new URL(`../../docs/${file}`, import.meta.url)).text())
      )
      const main = trace.samples.filter((row) => row.kind === "main")
      const summary = trace.samples.filter((row) => row.kind === "summary")
      yield* Console.log(file, { missing: trace.missing, local: trace.local })
      const groups = {
        main,
        hybrid: main.filter((row) => row.source === "hybrid"),
        fresh: main.filter((row) => row.source === "estimated"),
        summary
      }
      yield* Console.table(
        Object.entries(groups).flatMap(([group, rows]) =>
          (["current", "full", 3, 4] as const).map((method) => ({ group, ...analyze(rows, method).stats }))
        )
      )
      if (Bun.argv.includes("--detail")) yield* Console.table(analyze(trace.samples).errors)
    }
  }))
}
