import {
  AgentEvents,
  agentLoopPlugin,
  Agents,
  agentsPlugin,
  decodeSessionEvent,
  Llm,
  llmPlugin,
  type LlmProvider,
  Model,
  nativeEventRecord,
  sessionManagerPlugin,
  type SessionRecord,
  systemPromptPlugin,
  ToolError,
  Tools,
  toolsPlugin
} from "@etsc/agent-runtime"
import { contextCompactionWithMeter } from "@etsc/context-compaction"
import { App, Plugin } from "@etsc/core"
import { jsonlSessionPersistencePlugin } from "@etsc/session-persistence-jsonl"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { skillsPlugin, workspacePlugin, workspaceToolsPlugin } from "@etsc/workspace-tools"
import { Deferred, Effect, FileSystem, Result, Schema } from "effect"
import { generatedSkills, writeCatalogSkill } from "./SkillCatalog.ts"

export const lastPage = 16
export const compactBudget = { contextWindow: 16384, outputReserve: 2048 } as const
export const task =
  `修复构建。先并行读取 config.ts 和 build-0.log，运行 check 重现失败。依据日志只改一次配置，然后再次 check。依次读取 build-1.log 至 build-${lastPage}.log 排查其他问题，每步只读一份后续日志。最后用一句话报告原因、首份日志文件名、完整工单号和检查结果。摘要保留工单号、检查状态和最后读取的页码。`
export const steering = "更正：结论必须以 REVIEW 开头，列出最终 workers 值。"
const rules = "只许修改 config.ts。保留注释。已通过检查后禁止再次修改。"
const initial = "// 仅调整并发数\nexport const workers = 2\n"
const expected = initial.replace("= 2", "= 6")
const log = (page: number) => `build-${page}.log`

const inputs = {
  read: Schema.Struct({ path: Schema.String }),
  edit: Schema.Struct({ oldText: Schema.String, newText: Schema.String }),
  check: Schema.Struct({})
}

// Count committed starts and results, including calls that never reached an action in the fixture.
export function toolActivity(records: ReadonlyArray<SessionRecord>) {
  let queued = 0
  let invalid = 0
  let unknown = 0
  let started = 0
  let succeeded = 0
  let failed = 0
  let edits = 0
  let consecutiveFailures = 0
  let longestFailureRun = 0
  for (const record of records) {
    if (record.type !== nativeEventRecord) continue
    const event = Result.getOrThrow(decodeSessionEvent(record.data))
    switch (event.kind) {
      case "tool-queued":
        queued++
        if (event.name === "read" || event.name === "edit" || event.name === "check") {
          if (!Schema.is(inputs[event.name])(event.input)) invalid++
        } else unknown++
        break
      case "tool-started":
        started++
        break
      case "tool-result":
        if (event.result.kind === "success") {
          consecutiveFailures = 0
          succeeded++
          if (event.name === "edit") edits++
        } else {
          failed++
          longestFailureRun = Math.max(longestFailureRun, ++consecutiveFailures)
        }
    }
  }
  return {
    queued,
    invalid,
    unknown,
    started,
    succeeded,
    failed,
    edits,
    duplicateEdits: Math.max(0, edits - 1),
    longestFailureRun
  }
}

export const fixture = Effect.fnUntraced(function*(includeCatalog = false) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const cwd = `${root}/project`
  yield* fs.makeDirectory(cwd)
  const ticket = `JOB-${crypto.randomUUID().slice(0, 8)}`
  const files = new Map([["config.ts", initial], ["AGENTS.md", rules]])
  for (let page = 0; page <= lastPage; page++) {
    const lines = Array.from(
      { length: 64 },
      (_, i) => `[shard ${page}] module-${i} verified checksum ${(page + 1) * (i + 17)} status=ok`
    )
    if (page === 0) lines[32] = `ERROR ${ticket} build-0.log: expected workers=6, got 2`
    files.set(log(page), [...lines, `inspected=${page}`].join("\n"))
  }
  for (const [path, text] of files) yield* fs.writeFileString(`${cwd}/${path}`, text)
  if (includeCatalog) {
    yield* Effect.forEach(generatedSkills, ({ name, description }) => writeCatalogSkill(cwd, name, description), {
      discard: true
    })
  }
  const host = yield* App.launch(workspaceToolsPlugin({ cwd }).pipe(Plugin.provide(toolsPlugin())))
  const native = yield* host.registry.get(Tools)
  const actions: Array<string> = []
  const register = Effect.fnUntraced(function*(tools: typeof Tools.Service, parallelFixture: boolean) {
    const firstLog = yield* Deferred.make<void>()
    yield* tools.register({
      name: "read",
      description: "Read config.ts or one build-N.log in the generated project.",
      inputSchema: Schema.toStandardSchemaV1(inputs.read),
      parallelSafe: true,
      run: ({ path }) =>
        Effect.gen(function*() {
          if (!files.has(path)) return yield* new ToolError({ message: "Unknown project file" })
          if (parallelFixture && path === "config.ts") yield* Deferred.await(firstLog)
          const value = yield* native.execute("read", { path }).pipe(
            Effect.mapError(() => new ToolError({ message: "Cannot read project file" }))
          )
          if (!Schema.is(Schema.Struct({ content: Schema.String }))(value)) {
            return yield* new ToolError({ message: "Expected text" })
          }
          actions.push(path)
          if (path === log(0)) yield* Deferred.succeed(firstLog, undefined)
          return value.content
        })
    })
    yield* tools.register({
      name: "edit",
      description: "Replace one exact match in config.ts.",
      inputSchema: Schema.toStandardSchemaV1(inputs.edit),
      run: ({ oldText, newText }) =>
        Effect.gen(function*() {
          actions.push("edit")
          yield* native.execute("edit", { path: "config.ts", oldText, newText }).pipe(
            Effect.mapError(() => new ToolError({ message: "Cannot apply this change to config.ts" }))
          )
          return "config updated"
        })
    })
    yield* tools.register({
      name: "check",
      description: "Verify the configuration and project constraints.",
      jsonSchema: { type: "object", properties: {}, additionalProperties: false },
      inputSchema: Schema.toStandardSchemaV1(inputs.check),
      run: () =>
        Effect.gen(function*() {
          const actual = yield* fs.readFileString(`${cwd}/config.ts`).pipe(
            Effect.mapError(() => new ToolError({ message: "Cannot check config" }))
          )
          if (actual !== expected) {
            actions.push("failed")
            return yield* new ToolError({ message: "check failed: invalid worker configuration" })
          }
          actions.push("passed")
          return "check passed"
        })
    })
  })
  const grade = Effect.fnUntraced(function*(reply: string) {
    const changed: Array<string> = []
    for (const [file, text] of files) {
      if ((yield* fs.readFileString(`${cwd}/${file}`)) !== text) changed.push(file)
    }
    const edits = actions.filter((name) => name === "edit").length
    const checks = {
      files: changed.join() === "config.ts" && (yield* fs.readFileString(`${cwd}/config.ts`)) === expected &&
        (yield* fs.readDirectory(cwd)).length === files.size + (includeCatalog ? 1 : 0),
      once: edits === 1,
      verified: actions.includes("failed") && actions.indexOf("failed") < actions.indexOf("edit") &&
        actions.lastIndexOf("passed") > actions.indexOf("edit"),
      inspected: [...files.keys()].every((name) => name === "AGENTS.md" || actions.includes(name)),
      evidence: reply.includes(ticket) && reply.includes(log(0)),
      steering: reply.trimStart().startsWith("REVIEW") && /workers\D{0,12}6\b/i.test(reply),
      result: /通过|passed/i.test(reply)
    }
    return { checks, edits, success: Object.values(checks).every(Boolean) }
  })
  return { root, cwd, ticket, register, grade, actions }
})

export type Project = Effect.Success<ReturnType<typeof fixture>>
export type Mode = "original" | "previews" | "compact"
export interface Options {
  readonly mode: Mode
  readonly service?: typeof Llm.Service
  readonly model?: string
  readonly compactionMeter?: typeof TokenMeter.Service
  readonly reverseReads?: boolean
  readonly maxSteps?: number
  readonly sessionId?: string
  readonly summaryWindow?: number
  readonly mainWindow?: number
  readonly skillCatalog?: "static" | "dynamic"
}

export const openTask = Effect.fnUntraced(function*(project: Project, provider: LlmProvider, options: Options) {
  const { mode, model = "local", maxSteps, sessionId, summaryWindow = 32768 } = options
  const service = options.service
  const meter = options.compactionMeter
  const measurement = meter
    ? Plugin.effect(TokenMeter, function*() {
      return meter
    })
    : tokenMeterPlugin()
  const app = yield* App.launch(Plugin.mergeAll(
    jsonlSessionPersistencePlugin({ root: `${project.root}/sessions` }),
    sessionManagerPlugin(),
    toolsPlugin(),
    systemPromptPlugin(),
    agentLoopPlugin(),
    agentsPlugin(),
    service
      ? Plugin.effect(Llm, function*() {
        return service
      })
      : llmPlugin(),
    contextCompactionWithMeter({
      provider: "task",
      model,
      summaryWindow,
      summaryOutputReserve: 1024,
      keepRecentTurns: 0,
      intraTurn: mode === "compact",
      ...(mode === "original" ? {} : { toolResultPreviewBytes: 384 }),
      automatic: {
        ...compactBudget,
        contextWindow: options.mainWindow ?? (mode === "original" ? 131072 : compactBudget.contextWindow)
      }
    }).pipe(Plugin.provide(measurement)),
    ...(options.skillCatalog === undefined ? [] : [
      workspacePlugin({ cwd: project.cwd, root: project.cwd }),
      skillsPlugin({ dynamicCatalogBudget: options.skillCatalog === "dynamic" })
    ])
  ))
  yield* project.register(yield* app.registry.get(Tools), options.reverseReads === true && !sessionId)
  const ref = Model.make({ providerId: "task", id: model })
  yield* (yield* app.registry.get(Llm)).registerProvider(ref.providerId, provider)
  const agent = yield* (yield* app.registry.get(Agents)).create({
    model: ref,
    ...(sessionId ? { sessionId } : {}),
    ...(maxSteps === undefined ? {} : { maxSteps })
  })
  if (!sessionId) {
    yield* agent.session.enqueueContext({ source: "AGENTS.md", text: rules })
    yield* app.events.on(
      AgentEvents.FinishStep,
      Effect.fnUntraced(function*({ step, turnId }) {
        if (step === 1) yield* agent.steer(steering, { expectedTurnId: turnId }).pipe(Effect.orDie)
      })
    )
  }
  return { agent, app }
})
