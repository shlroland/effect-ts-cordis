import { inputLimits } from "@etsc/context-compaction"
import { App } from "@etsc/core"
import { layer } from "@etsc/loader"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Console, Effect } from "effect"
import { runOffline } from "./Offline.ts"
import { catalogTexts, generatedSkills } from "./SkillCatalog.ts"
import { compactBudget, steering, task } from "./Task.ts"

const nameCount = (text: string) => Array.from(text.matchAll(/Available skill: \{"name":/g)).length

export const catalogTask = Effect.fn("catalogTask")(
  function*(contextWindow: number, skillCatalog: "static" | "dynamic") {
    const { available } = yield* inputLimits({ ...compactBudget, contextWindow })
    const run = yield* runOffline({
      mode: "compact",
      mainWindow: contextWindow,
      skillCatalog,
      logCost: 1206,
      inputLimit: available
    })
    const { registry } = yield* App.launch(tokenMeterPlugin())
    const meter = yield* registry.get(TokenMeter)
    const estimates = yield* Effect.forEach(
      run.prompts,
      (prompt) => meter.measure({ model: run.model, tools: run.tools, prompt }).pipe(Effect.map(({ total }) => total))
    )
    const initialCost = run.initialCatalog === "" ? 0 : yield* meter.estimate(run.initialCatalog)
    const evidence = run.report.checks.evidence &&
      run.prompts.slice(1).every((prompt) => JSON.stringify(prompt).includes(run.ticket))
    const retainedInputs = run.prompts.length > 0 && run.prompts.every((prompt, index) => {
      const input = JSON.stringify(prompt)
      return input.includes(task) && input.includes("只许修改 config.ts") && (index === 0 || input.includes(steering))
    })
    return {
      contextWindow,
      available,
      skillCatalog,
      skills: generatedSkills.length,
      initialNames: nameCount(run.initialCatalog),
      initialCost,
      firstSentNames: run.prompts[0] ? nameCount(catalogTexts(run.prompts[0]).join("\n")) : 0,
      peakEstimated: estimates.length ? Math.max(...estimates) : 0,
      peakSimulated: run.inputs.length ? Math.max(...run.inputs) : 0,
      totalEstimated: estimates.reduce((sum, size) => sum + size, 0),
      rawUnder: estimates.filter((size, index) => size <= available && run.inputs[index]! > available).length,
      rawOver: estimates.filter((size, index) => size > available && run.inputs[index]! <= available).length,
      rejected: run.rejected,
      retries: run.retries,
      requests: run.report.requests,
      summaries: run.report.summaries,
      commits: run.report.commits,
      toolsStarted: run.report.tools.started,
      toolsSucceeded: run.report.tools.succeeded,
      edits: run.report.edits,
      evidence,
      retainedInputs,
      success: run.report.success,
      outcome: run.report.outcome
    }
  },
  Effect.scoped,
  Effect.provide(layer)
)

if (import.meta.main) {
  await Effect.runPromise(Effect.gen(function*() {
    const rows = []
    for (const contextWindow of [8192, 16384, 32768]) {
      for (const catalog of ["static", "dynamic"] as const) rows.push(yield* catalogTask(contextWindow, catalog))
    }
    yield* Console.table(rows)
  }))
}
