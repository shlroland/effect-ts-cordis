import { compactionRecord } from "@etsc/agent-runtime"
import { SummaryBudget } from "@etsc/context-compaction"
import { layer } from "@etsc/loader"
import { Console, Effect, Result, Stream } from "effect"
import { LanguageModel, type Prompt } from "effect/ai"
import { fixture, lastPage, openTask, type Options, task, toolActivity } from "./Task.ts"

const usage = { inputTokens: {}, outputTokens: {} }
const ticket = (text: string) => text.match(/JOB-[a-f0-9]{8}/)?.[0]
const page = (text: string) => Math.max(-1, ...Array.from(text.matchAll(/inspected=(\d+)/g), (m) => Number(m[1])))

function summarize(input: string, omit: boolean) {
  return [
    omit ? "" : ticket(input),
    input.includes("REVIEW") ? "REVIEW" : "",
    input.includes("workers=6") ? "workers=6" : "",
    input.includes("config updated") ? "config updated" : "",
    input.includes("check passed") ? "check passed" : "",
    input.includes("check failed") ? "check failed" : "",
    `inspected=${page(input)}`
  ].filter(Boolean).join(" ")
}

const read = (path: string) => ({ type: "tool-call", name: "read", id: path, params: { path } } as const)
const check = { type: "tool-call", name: "check", id: "check", params: {} } as const

function decide(prompt: Prompt.Prompt) {
  const text = JSON.stringify(prompt)
  const last = page(text)
  if (last < 0) return [read("config.ts"), read("build-0.log")]
  if (!text.includes("check failed")) return [check]
  if (!text.includes("config updated")) {
    const workers = text.match(/workers=(\d+)/)?.[1]
    if (workers) {
      return [
        {
          type: "tool-call",
          name: "edit",
          id: "fix",
          params: { oldText: "workers = 2", newText: `workers = ${workers}` }
        } as const
      ]
    }
  }
  if (!text.includes("check passed")) return [check]
  if (last < lastPage) return [read(`build-${last + 1}.log`)]
  const proof = ticket(text)
  const workers = text.match(/workers=(\d+)/)?.[1]
  const reply = proof && workers
    ? `${text.includes("REVIEW") ? "REVIEW" : ""} build-0.log ${proof} workers=${workers} check passed`
    : "Missing evidence"
  return [{ type: "text-delta", id: "answer", delta: reply } as const]
}

// Independent of the local estimator. C5 observed about 1,206 tokens per log including its tool call.
function simulatedInput(prompt: Prompt.Prompt, logCost: number) {
  const logs = prompt.content.filter((message) =>
    message.role === "tool" &&
    message.content.some((part) =>
      part.type === "tool-result" && typeof part.result === "string" && part.result.includes("inspected=")
    )
  ).length
  return 532 + logs * logCost
}

export function offline(omit = false, logCost?: number) {
  const prompts: Array<Prompt.Prompt> = []
  const summaries: Array<string> = []
  const inputs: Array<number> = []
  const cuts: Array<number> = []
  const stages: Array<SummaryBudget["stage"]> = []
  const responses: Parameters<typeof LanguageModel.make>[0] = {
    generateText: ({ prompt }) =>
      Effect.map(SummaryBudget, (budget) => {
        if (budget) stages.push(budget.stage)
        cuts.push(prompts.length)
        const text = summarize(JSON.stringify(prompt), omit)
        summaries.push(text)
        return [{ type: "text", text }, { type: "finish", reason: "stop", usage }]
      }),
    streamText: ({ prompt }) => {
      prompts.push(prompt)
      const parts = decide(prompt)
      const total = logCost === undefined ? undefined : simulatedInput(prompt, logCost)
      if (total !== undefined) inputs.push(total)
      const reported = total === undefined ? usage : { inputTokens: { total }, outputTokens: {} }
      return Stream.fromIterable([
        ...parts,
        { type: "finish", reason: parts[0]?.type === "tool-call" ? "tool-calls" : "stop", usage: reported } as const
      ])
    }
  }
  return { prompts, summaries, inputs, cuts, stages, responses, provider: () => LanguageModel.make(responses) }
}

export const runOffline = Effect.fn("longTask")(
  function*(options: Options & { omit?: boolean; logCost?: number }) {
    const project = yield* fixture()
    const model = offline(options.omit, options.logCost)
    const { agent } = yield* openTask(project, model.provider, { ...options, reverseReads: true })
    const result = yield* agent.send(task).pipe(Effect.result)
    const reply = Result.isSuccess(result) ? result.success : ""
    const grade = yield* project.grade(reply)
    const records = yield* agent.session.records
    const commits = records.filter((r) => r.type === compactionRecord).length
    const outcome = Result.isFailure(result) ? result.failure.message : grade.success ? "completed" : "incomplete"
    const report = {
      outcome,
      ...grade,
      tools: toolActivity(records),
      requests: model.prompts.length,
      summaries: model.summaries.length,
      commits
    }
    return {
      report,
      prompts: model.prompts,
      inputs: model.inputs,
      stages: model.stages,
      actions: project.actions,
      ticket: project.ticket,
      reply
    }
  },
  Effect.scoped,
  Effect.provide(layer)
)

if (import.meta.main) {
  await Effect.runPromise(Effect.gen(function*() {
    for (const mode of ["original", "previews", "compact"] as const) {
      yield* Console.log(mode, (yield* runOffline({ mode })).report)
    }
  }))
}
