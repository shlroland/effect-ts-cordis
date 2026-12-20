import { Cordis } from "@etsc/core"
import * as Uuid from "@etsc/shared/Uuid"
import { Cause, Effect, Exit, Schema } from "effect"
import {
  makeTools,
  type PreparedTool,
  startTool,
  type ToolDefinition,
  ToolError,
  Tools,
  whileAvailable
} from "../Tools.ts"

interface ToolContext {
  readonly signal: AbortSignal
  readonly callId?: string
}

interface CordisToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Schema.JsonObject
  readonly output: {
    readonly schema: Schema.JsonObject
    readonly render: (args: unknown, value: Schema.Json) => ReadonlyArray<unknown>
    readonly presentationMeta?: (args: unknown, value: Schema.Json) => Schema.Json
  }
  readonly execute: (input: unknown, context: ToolContext) => Promise<unknown>
  readonly deferLoading?: boolean
  readonly timeoutMs?: number
}

interface ToolRegistration extends ToolDefinition {
  readonly definition: CordisToolDefinition
  readonly permissionAction?: string
  readonly parallelSafe?: boolean
  readonly prepare: (input: unknown, context: ToolContext) => Effect.Effect<PreparedTool<unknown>, ToolError>
}

interface ToolSchema {
  readonly name: string
  readonly description: string
  readonly parameters: CordisToolDefinition["parameters"]
  readonly deferLoading?: boolean
}

interface ToolSource {
  get(name: string, scope?: object): CordisToolDefinition | undefined
  getAll(scope?: object): ReadonlyArray<CordisToolDefinition>
}

interface ToolRoot extends ToolSource {
  include(source: ToolSource): () => void
}

interface ToolStep {
  readonly agent: object
  readonly declarations: ReadonlyArray<CordisToolDefinition>
  declares(definition: CordisToolDefinition): boolean
}

interface Batch {
  readonly calls: ReadonlyArray<
    { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly arguments: string }
  >
  readonly signal: AbortSignal
  readonly agent?: object
  readonly toolStep?: ToolStep
}

interface BatchResult {
  readonly results: ReadonlyArray<{
    readonly result: {
      readonly isError: boolean
      readonly value?: unknown
      readonly error?: { readonly message: string }
    }
  }>
}

interface PromptContext {
  readonly scope?: object
  readonly toolStep?: ToolStep
}

interface SystemPrompt {
  tools(provider: (context: PromptContext) => object): () => void
}

export interface DshToolsOptions {
  readonly scopeOf: (context: Cordis.Context) => object | undefined
  readonly scopeChainOf: (scope: object | undefined) => ReadonlyArray<object>
  readonly assertSupportedJsonSchema: (schema: unknown) => void
  readonly runBatch: (
    ctx: Cordis.Context,
    batch: Batch,
    get: (name: string, scope?: object, step?: ToolStep) => CordisToolDefinition | undefined
  ) => Promise<BatchResult>
}

const asToolError = (cause: unknown) => cause instanceof ToolError ? cause : new ToolError({ message: String(cause) })

export function cordisTools(options: DshToolsOptions) {
  return {
    name: "etsc-tools",
    inject: ["systemPrompt"],
    apply(ctx: Cordis.Context) {
      const systemPrompt = ctx.get("systemPrompt") as SystemPrompt
      const roots = new WeakMap<object, { root: ToolRoot | undefined }>()
      const unscoped = {}
      const includedRoots = new WeakSet<ToolRoot>()
      const selectRoot = (scope?: object): ToolRoot => {
        for (const key of [...options.scopeChainOf(scope), unscoped]) {
          const selection = roots.get(key)
          if (selection?.root !== undefined) return selection.root
          if (selection !== undefined) break
        }
        throw new Error("The selected tool registry is unavailable")
      }
      const onChange = () => ctx.emit("tools/change")
      const registry: ReturnType<typeof makeTools<ToolRegistration>> = makeTools<ToolRegistration>({
        events: ctx.events,
        onChange,
        scopeChainOf: options.scopeChainOf,
        adapt: ({ name, description, inputSchema, parallelSafe, permissionAction, prepare }) => ({
          name,
          description,
          inputSchema,
          parallelSafe,
          ...(permissionAction === undefined ? {} : { permissionAction }),
          prepare,
          definition: {
            name,
            description,
            parameters: inputSchema,
            output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
            execute: (input, { signal }) =>
              Effect.runPromise(
                prepare(input).pipe(
                  Effect.flatMap(({ run, targets, unavailable }) =>
                    whileAvailable(registry.authorizeTool(name, targets), unavailable).pipe(Effect.andThen(run))
                  )
                ),
                { signal }
              )
          }
        }),
        execute: (tool, input, execution, currentStepTools) =>
          Effect.gen(function*() {
            const { definition, name } = tool
            const id = yield* Uuid.v4
            const runtime = yield* Effect.context<never>()
            const runExit = Effect.runPromiseExitWith(runtime)
            const run = Effect.runPromiseWith(runtime)
            const prepareCall = (args: unknown, context: ToolContext, signal: AbortSignal) => {
              return runExit(
                tool.prepare(args, context).pipe(
                  Effect.flatMap(({ input, run, targets, unavailable }) =>
                    whileAvailable(startTool(execution, input, targets), unavailable).pipe(Effect.as(run))
                  )
                ),
                { signal }
              )
            }
            let preparation: ReturnType<typeof prepareCall> | undefined
            const executeBatch = (signal: AbortSignal) => {
              const offered: CordisToolDefinition = {
                ...definition,
                async execute(args, context) {
                  if (context.callId !== undefined && context.callId !== id) return definition.execute(args, context)
                  const callSignal = AbortSignal.any([signal, context.signal])
                  callSignal.throwIfAborted()
                  if (preparation !== undefined) {
                    throw new ToolError({ message: `Tool call already dispatched: ${name}` })
                  }
                  preparation = prepareCall(args, context, callSignal)
                  const exit = await preparation
                  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
                  callSignal.throwIfAborted()
                  return run(exit.value, { signal: callSignal })
                }
              }
              const root = selectRoot()
              return options.runBatch(ctx, {
                signal,
                calls: [{ type: "tool-call", id, name, arguments: JSON.stringify(input) }]
              }, (name) => {
                const entry = currentStepTools().get(name)
                return entry === tool && root.get(name) === definition ? offered : undefined
              })
            }
            return yield* Effect.gen(function*() {
              const batch = yield* Effect.result(Effect.tryPromise({ try: executeBatch, catch: asToolError }))
              const exit = yield* Effect.promise(async () => preparation)
              // The DSH pipeline materializes failures as tool results. Keep Effect
              // failures from approval and Session writes in their original channel.
              if (exit !== undefined && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                return yield* Effect.failCause(exit.cause)
              }
              const { results } = yield* Effect.fromResult(batch)
              const first = results[0]?.result
              if (first === undefined || first.isError) {
                return yield* new ToolError({ message: first?.error?.message ?? `Tool failed: ${name}` })
              }
              return yield* Schema.decodeUnknownEffect(Schema.Json)(first.value).pipe(
                Effect.mapError((cause) => new ToolError({ message: cause.message }))
              )
            }).pipe(
              // Settle approval and any in-flight tool-started append before the
              // loop records an interruption outcome.
              Effect.onInterrupt(() =>
                Effect.promise(async () => {
                  await preparation
                })
              )
            )
          })
      })
      const registrations = new Set<() => void>()
      ctx.effect(
        () => () => {
          for (const remove of registrations) remove()
          registrations.clear()
        },
        "tools.cleanup()"
      )

      const guards = new Map<
        object | undefined,
        Set<(execution: { readonly agent?: object }) => string | object | undefined>
      >()
      class CordisTools extends Cordis.Service {
        register(definition: CordisToolDefinition) {
          const { output, timeoutMs } = definition
          if (
            typeof output?.render !== "function" ||
            (output.presentationMeta !== undefined && typeof output.presentationMeta !== "function")
          ) {
            throw new TypeError(`tool "${definition.name}" must declare output { schema, render }`)
          }
          options.assertSupportedJsonSchema(output.schema)
          if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
            throw new TypeError(`tool "${definition.name}" timeoutMs must be a positive finite number`)
          }
          const scope = options.scopeOf(this.ctx)
          return this.ctx.effect(function*() {
            const remove = registry.insert({
              name: definition.name,
              description: definition.description,
              get inputSchema() {
                return definition.parameters
              },
              prepare: (input, context) =>
                Effect.succeed({
                  input,
                  run: Effect.tryPromise({ try: () => definition.execute(input, context), catch: asToolError })
                }),
              // Direct Cordis dispatch bypasses the native step adapter.
              definition: {
                ...definition,
                async execute(input, context) {
                  await Effect.runPromise(registry.authorizeTool(definition.name), { signal: context.signal })
                  return definition.execute(input, context)
                }
              }
            }, scope)
            registrations.add(remove)
            yield () => {
              if (registrations.delete(remove)) {
                remove()
                onChange()
              }
            }
            onChange()
          }, "tools.register()")
        }

        restrict(filter: Parameters<typeof registry.restrict>[1]) {
          const scope = options.scopeOf(this.ctx)
          if (scope === undefined) throw new Error("tools.restrict() requires a scoped context")
          return this.ctx.effect(function*() {
            const remove = registry.restrict(scope, filter)
            yield () => {
              remove()
              onChange()
            }
            onChange()
          }, "tools.restrict()")
        }

        get(name: string, scope?: object) {
          return selectRoot(scope).get(name, scope)
        }

        getAll(scope?: object) {
          return selectRoot(scope).getAll(scope)
        }

        setRoot(root: ToolRoot) {
          const caller = this.ctx
          const scope = options.scopeOf(caller)
          const key = scope ?? unscoped
          if (roots.get(key)?.root !== undefined) {
            throw new Error("Only one root tool registry may be installed in each scope")
          }
          const selection: { root: ToolRoot | undefined } = { root }
          return caller.effect(function*() {
            if (!includedRoots.has(root)) {
              const undo = root.include({
                get: (name, viewer) => registry.view(viewer).visible.get(name)?.definition,
                getAll: (viewer) => Array.from(registry.view(viewer).visible.values(), ({ definition }) => definition)
              })
              try {
                root.getAll(scope)
              } catch (error) {
                undo()
                throw error
              }
              includedRoots.add(root)
            }
            roots.set(key, selection)
            yield () => {
              selection.root = undefined
              onChange()
            }
            onChange()
          }, "tools.setRoot()")
        }

        execute(batch: Batch) {
          const root = selectRoot(batch.agent)
          return options.runBatch(ctx, batch, (name, scope, step) => {
            const definition = root.get(name, scope)
            return definition !== undefined && (step?.declares(definition) ?? true) ? definition : undefined
          })
        }

        guard(guard: (execution: { readonly agent?: object }) => string | object | undefined) {
          const scope = options.scopeOf(this.ctx)
          return this.ctx.effect(() => {
            const registration = (execution: { readonly agent?: object }) => guard(execution)
            const layer = guards.get(scope) ?? new Set()
            layer.add(registration)
            guards.set(scope, layer)
            return () => {
              layer.delete(registration)
              if (layer.size === 0) guards.delete(scope)
            }
          }, "tools.guard()")
        }

        checkGuards(execution: { readonly agent?: object }) {
          for (const scope of [undefined, ...[...options.scopeChainOf(execution.agent)].reverse()]) {
            for (const guard of guards.get(scope) ?? []) {
              const denial = guard(execution)
              if (denial !== undefined) return typeof denial === "string" ? { reason: denial } : denial
            }
          }
        }
      }
      ctx.provide(Tools.key, registry.service)
      const tools = new CordisTools(ctx, "tools")
      systemPrompt.tools(({ scope, toolStep }) => {
        const definitions = toolStep !== undefined && toolStep.agent === scope
          ? toolStep.declarations
          : tools.getAll(scope)
        const schemas: ReadonlyArray<ToolSchema> = definitions.map((
          { deferLoading, name, description, parameters }
        ) => ({
          name,
          description,
          parameters: structuredClone(parameters),
          ...(deferLoading === true ? { deferLoading } : {})
        }))
        return {
          schemas,
          knownNames: [...new Set([...schemas.map(({ name }) => name), ...registry.view(scope).knownNames])]
        }
      })
    }
  }
}
