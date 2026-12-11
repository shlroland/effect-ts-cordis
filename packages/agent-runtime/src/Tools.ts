import { Events, Plugin } from "@etsc/core"
import { Deferred, Effect, Fiber, Schema, type Scope, Semaphore } from "effect"
import type { StandardJSONSchemaV1, StandardSchemaV1 } from "effect/StandardSchema"
import type { Session, TurnId } from "./Session.ts"

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Schema.JsonObject
}

type Handler<A> = (input: A) => Effect.Effect<Schema.Json, ToolError>

export interface Tool<A> {
  readonly name: string
  readonly description: string
  readonly inputSchema: StandardSchemaV1<unknown, A>
  /** Model-facing description for validators without Standard JSON Schema support. */
  readonly jsonSchema?: Schema.JsonObject
  /** Allow overlap with other parallel-safe calls in the same model step. */
  readonly parallelSafe?: boolean
  /** Check the validated input before entering the handler. */
  readonly beforeRun?: (input: NoInfer<A>) => Effect.Effect<void, ToolError>
  readonly run: Handler<NoInfer<A>>
}

/** Define a tool with handler inputs inferred from its Standard Schema. */
export function makeTool<A>(tool: Tool<A>): Tool<A> {
  return tool
}

export class ToolError extends Schema.TaggedError<ToolError>()("ToolError", {
  message: Schema.String
}) {}

interface ToolTurn {
  readonly sessionId: Session["id"]
  readonly turnId: TurnId
  readonly step: number
  readonly callId: string
}

export interface ToolCall {
  readonly name: string
  /** Validated input for native tools. For DSH tools, input at the definition's entry point. */
  readonly input: unknown
  readonly turn?: ToolTurn
}

export interface ToolEvents {
  /** Awaited in registration order. Fail with ToolError to reject the call. */
  readonly "etsc/tools/pre-execute": Events.EventSpec<ToolCall, ToolError>
}

export interface ToolExecution<E> {
  readonly check: Effect.Effect<void, ToolError>
  readonly approve: (input: unknown) => Effect.Effect<void, ToolError>
  readonly started: Effect.Effect<void, E>
}

export function startTool<E>({ check, approve, started }: ToolExecution<E>, input: unknown) {
  return check.pipe(
    Effect.andThen(() => approve(input)),
    Effect.andThen(check),
    Effect.andThen(started),
    Effect.andThen(check)
  )
}

export interface PreparedTool<A = Schema.Json> {
  readonly input: unknown
  readonly run: Effect.Effect<A, ToolError>
}

function prepareTool<A>(tool: Tool<A>) {
  const { beforeRun, description, name } = tool
  const invalid = (reason: unknown) => new ToolError({ message: `Invalid input for ${name}: ${String(reason)}` })
  const standard: StandardSchemaV1.Props<unknown, A> & Partial<Pick<StandardJSONSchemaV1.Props, "jsonSchema">> =
    tool.inputSchema["~standard"]
  if (standard?.version !== 1 || typeof standard.validate !== "function") {
    throw new TypeError("inputSchema must implement Standard Schema V1")
  }
  const inputSchema = Schema.decodeUnknownSync(Schema.JsonObject)(
    tool.jsonSchema ?? standard.jsonSchema?.input({ target: "draft-2020-12" }) ?? {}
  )
  const prepare = Effect.fnUntraced(function*(input: unknown): Effect.fn.Return<PreparedTool, ToolError> {
    const result = yield* Effect.tryPromise({ try: async () => standard.validate(input), catch: invalid })
    if (result.issues) {
      return yield* invalid(result.issues.map((issue) => issue.message).join(", "))
    }
    if (beforeRun !== undefined) yield* beforeRun(result.value)
    return { input: result.value, run: Effect.suspend(() => tool.run(result.value)) }
  })
  return { name, description, inputSchema, parallelSafe: tool.parallelSafe === true, prepare }
}

type Registration = Effect.Effect<void, ToolError, Scope.Scope>

interface ToolSnapshot {
  readonly definitions: ReadonlyArray<ToolDefinition>
  readonly execute: <E = never>(
    name: string,
    input: Schema.Json,
    started?: Effect.Effect<void, E>,
    turn?: ToolTurn
  ) => Effect.Effect<Schema.Json, ToolError | E>
  readonly makeBatch: <E>() => Effect.Effect<ToolBatch<E>, never, Scope.Scope>
}

interface ToolBatch<E> {
  readonly enqueue: (name: string, run: Effect.Effect<void, E>) => Effect.Effect<void>
  readonly awaitFailure: Effect.Effect<never, E>
  readonly join: Effect.Effect<void, E>
  readonly stop: Effect.Effect<void>
}

function makeToolBatch<E>(parallelSafe: (name: string) => boolean): Effect.Effect<ToolBatch<E>, never, Scope.Scope> {
  return Effect.gen(function*() {
    const scope = yield* Effect.scope
    const permits = yield* Semaphore.make(4)
    const failure = yield* Deferred.make<never, E>()
    const workers: Array<Fiber.Fiber<void, E>> = []
    let exclusive: Fiber.Fiber<void, E> | undefined
    let parallel: Array<Fiber.Fiber<void, E>> = []
    let stopped = false
    return {
      enqueue: Effect.fnUntraced(function*(name, run) {
        const concurrent = parallelSafe(name)
        // An exclusive call waits for the preceding group and gates the next group.
        const barrier = !concurrent && parallel.length > 0
          ? Fiber.joinAll(parallel)
          : exclusive === undefined
          ? Effect.void
          : Fiber.join(exclusive)
        const work = barrier.pipe(
          Effect.andThen(concurrent ? permits.withPermit(run) : run),
          Effect.tapCause((cause) => stopped ? Effect.void : Deferred.failCause(failure, cause))
        )
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            const worker = yield* Effect.forkIn(restore(work), scope)
            workers.push(worker)
            if (concurrent) {
              parallel.push(worker)
            } else {
              exclusive = worker
              parallel = []
            }
          })
        )
      }),
      awaitFailure: Deferred.await(failure),
      join: Effect.suspend(() => Fiber.joinAll(workers)).pipe(Effect.asVoid),
      stop: Effect.suspend(() => {
        stopped = true
        return Fiber.interruptAll(workers)
      })
    }
  })
}

export const Tools = Plugin.service("@etsc/agent-runtime/Tools")<{
  readonly register: <A>(tool: Tool<A>) => Registration
  readonly list: Effect.Effect<ReadonlyArray<ToolDefinition>>
  readonly execute: (name: string, input: Schema.Json) => Effect.Effect<Schema.Json, ToolError>
  readonly snapshot: Effect.Effect<ToolSnapshot>
}>()

function describeTools(entries: Iterable<ToolDefinition>): ReadonlyArray<ToolDefinition> {
  return Array.from(entries, ({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema: structuredClone(inputSchema)
  }))
}

function retainCurrentTools<Entry>(offered: ReadonlyMap<string, Entry>, current: ReadonlyMap<string, Entry>) {
  const visible = new Map<string, Entry>()
  for (const [name, entry] of offered) {
    if (current.get(name) === entry) visible.set(name, entry)
  }
  return visible
}

function insertTool<Entry extends ToolDefinition>(entries: Map<string, Entry>, entry: Entry) {
  const { name } = entry
  if (name === "run_code") throw new ToolError({ message: `Tool name is reserved: ${name}` })
  if (entries.has(name)) throw new ToolError({ message: `Tool already registered: ${name}` })
  entries.set(name, entry)
  return () => {
    if (entries.get(name) === entry) entries.delete(name)
  }
}

interface ToolRestriction {
  readonly allow?: ReadonlyArray<string>
  readonly deny?: ReadonlyArray<string>
}

interface ToolRegistryOptions<Entry extends ToolDefinition> {
  readonly events: Events.Events<ToolEvents>
  readonly adapt: (tool: ReturnType<typeof prepareTool>) => Entry
  readonly execute: <E>(
    entry: Entry,
    input: Schema.Json,
    execution: ToolExecution<E>,
    currentStepTools: () => ReadonlyMap<string, Entry>
  ) => Effect.Effect<Schema.Json, ToolError | E>
  readonly onChange?: () => void
  readonly scopeChainOf?: (scope: object | undefined) => ReadonlyArray<object>
}

export function makeTools<Entry extends ToolDefinition & { readonly parallelSafe?: boolean }>({
  events,
  adapt,
  execute,
  onChange,
  scopeChainOf = () => []
}: ToolRegistryOptions<Entry>) {
  const global = new Map<string, Entry>()
  const scoped = new WeakMap<object, Map<string, Entry>>()
  const restrictions = new WeakMap<object, Set<(name: string) => boolean>>()
  const checkCurrent = (name: string, entry: Entry) =>
    Effect.suspend(() =>
      global.get(name) === entry
        ? Effect.void
        : Effect.fail(new ToolError({ message: `Tool is no longer available for this step: ${name}` }))
    )

  function insert(registration: Entry, scope?: object) {
    if (scope === undefined) return insertTool(global, registration)
    const layer = scoped.get(scope) ?? new Map<string, Entry>()
    const remove = insertTool(layer, registration)
    scoped.set(scope, layer)
    return () => {
      remove()
      if (layer.size === 0) scoped.delete(scope)
    }
  }

  function inheritedTools(chain: ReadonlyArray<object>, scope?: object) {
    const inherited = new Map(global)
    for (const key of [...chain].reverse()) {
      if (key === scope) continue
      for (const [name, tool] of scoped.get(key) ?? []) inherited.set(name, tool)
    }
    return inherited
  }

  function view(scope?: object) {
    const chain = scopeChainOf(scope)
    const visible = inheritedTools(chain, scope)
    const knownNames = new Set(visible.keys())
    for (const key of chain) {
      for (const admits of restrictions.get(key) ?? []) {
        for (const name of visible.keys()) {
          if (!admits(name)) visible.delete(name)
        }
      }
    }
    for (const [name, tool] of scope === undefined ? [] : scoped.get(scope) ?? []) {
      knownNames.add(name)
      visible.set(name, tool)
    }
    return { visible, knownNames }
  }

  function restrict(scope: object, { allow, deny }: ToolRestriction) {
    if (allow === undefined && deny === undefined) throw new Error("tools.restrict() requires allow or deny")
    const inherited = inheritedTools(scopeChainOf(scope), scope)
    for (const name of [...allow ?? [], ...deny ?? []]) {
      if (!inherited.has(name)) throw new Error(`tools.restrict() names an unknown inherited tool: ${name}`)
    }
    const allowed = allow === undefined ? undefined : new Set(allow)
    const denied = new Set(deny)
    const admits = (name: string) => (allowed === undefined || allowed.has(name)) && !denied.has(name)
    const layer = restrictions.get(scope) ?? new Set()
    layer.add(admits)
    restrictions.set(scope, layer)
    return () => {
      layer.delete(admits)
      if (layer.size === 0) restrictions.delete(scope)
    }
  }

  async function resolve(
    scope: object,
    signal: AbortSignal,
    condition: (entry: Entry) => Promise<boolean> | undefined
  ) {
    const admitted = new Map<string, Entry>()
    signal.throwIfAborted()
    for (const [name, entry] of view(scope).visible) {
      const decision = condition(entry)
      const enabled = decision === undefined || await decision
      signal.throwIfAborted()
      if (enabled) admitted.set(name, entry)
    }
    return {
      dispose: () => admitted.clear(),
      view(requestedScope: object | undefined) {
        if (requestedScope !== scope || admitted.size === 0) return new Map<string, Entry>()
        return retainCurrentTools(admitted, view(scope).visible)
      }
    }
  }

  const service: typeof Tools.Service = {
    register: <A>(tool: Tool<A>) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            const remove = insert(adapt(prepareTool(tool)))
            try {
              onChange?.()
            } catch (cause) {
              remove()
              throw cause
            }
            return remove
          },
          catch: (cause) =>
            cause instanceof ToolError
              ? cause
              : new ToolError({ message: `Invalid schema for ${tool.name}: ${String(cause)}` })
        }),
        (remove) =>
          Effect.sync(() => {
            remove()
            onChange?.()
          })
      ).pipe(Effect.asVoid),
    list: Effect.sync(() => describeTools(global.values())),
    execute: Effect.fnUntraced(function*(name, input) {
      const tool = global.get(name)
      if (tool === undefined) return yield* new ToolError({ message: `Unknown tool: ${name}` })
      return yield* execute(tool, input, {
        check: checkCurrent(name, tool),
        approve: (input) => events.serial("etsc/tools/pre-execute", { name, input }),
        started: Effect.void
      }, () => global)
    }),
    snapshot: Effect.sync(() => {
      const offered = new Map(global)
      const currentStepTools = () => retainCurrentTools(offered, global)
      return {
        definitions: describeTools(offered.values()),
        execute: Effect.fnUntraced(function*<E>(
          name: string,
          input: Schema.Json,
          started?: Effect.Effect<void, E>,
          turn?: ToolTurn
        ) {
          const tool = offered.get(name)
          if (tool === undefined) return yield* new ToolError({ message: `Tool was not offered to the model: ${name}` })
          const check = checkCurrent(name, tool)
          yield* check
          return yield* execute(tool, input, {
            check,
            approve: (input) =>
              events.serial("etsc/tools/pre-execute", { name, input, ...(turn === undefined ? {} : { turn }) }),
            started: started ?? Effect.void
          }, currentStepTools)
        }),
        makeBatch: <E>() => makeToolBatch<E>((name) => offered.get(name)?.parallelSafe === true)
      }
    })
  }
  return { service, insert, restrict, view, resolve }
}

const nativeTools = Plugin.effect(Tools, function*() {
  return makeTools({
    events: yield* Events.as<ToolEvents>(),
    adapt: (tool) => tool,
    execute: (tool, input, execution) =>
      tool.prepare(input).pipe(
        Effect.flatMap(({ input, run }) => startTool(execution, input).pipe(Effect.andThen(run)))
      )
  }).service
})

export const toolsPlugin = () => nativeTools
