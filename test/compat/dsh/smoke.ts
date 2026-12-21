import { Tools as EffectTools, toolsPlugin } from "@etsc/agent-runtime"
import { App, Plugin } from "@etsc/core"
import { spawnSync } from "bun"
import { Effect, Exit, Schema, Scope } from "effect"
import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import * as BridgeContext from "../../../packages/core/src/bridge/Context.ts"
import type { CordisComponent } from "../../../packages/core/src/bridge/internal/pluginEntry.ts"

const [checkout, target] = process.argv.slice(2)
assert(checkout, "Usage: bun test/compat/dsh/smoke.ts <DSH checkout>")
const source = resolve(checkout)

interface Mount {
  await(): Promise<unknown>
  update(config: { root: string }): unknown
  dispose(): Promise<void>
}

interface Host extends Pick<BridgeContext.Context, "get" | "on" | "parallel" | "waterfall"> {
  plugin(component: CordisComponent, config?: unknown): Mount
}

interface Unit {
  putRecord(table: string, key: string, value: unknown): Promise<void>
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>> }>
}

interface Storage {
  readonly backend: { get(name: string): { readonly kv: { open(descriptor: object): Promise<Unit> } } }
}

async function verifyStorage(host: Host, dir: string) {
  const hubModule = await import(join(source, "packages/storage/storage/src/index.ts"))
  const backendModule = await import(join(source, "packages/storage/storage-json/src/index.ts"))
  const hub = host.plugin(hubModule.default)
  try {
    await hub.await()
    const invalid = host.plugin(backendModule)
    try {
      await assert.rejects(invalid.await(), /root/i)
      assert.equal(host.get("storage.backend.json"), undefined)
    } finally {
      await invalid.dispose()
    }

    const firstRoot = join(dir, "first")
    const secondRoot = join(dir, "second")
    const backend = host.plugin(backendModule, { root: firstRoot })
    try {
      await backend.await()
      // The pinned DSH checkout supplies the runtime type for this service.
      const storage = host.get("storage") as Storage
      const descriptor = { name: "probe", version: 1, tables: ["entries"], hasGlobal: false }
      const first = await storage.backend.get("json").kv.open(descriptor)
      await first.putRecord("entries", "key", { count: 1 })
      assert.deepEqual({ ...(await first.loadAll()).tables.entries }, { key: { count: 1 } })
      await access(join(firstRoot, "probe.json"))

      await backend.update({ root: secondRoot })
      await assert.rejects(first.loadAll(), /closed/i)
      const second = await storage.backend.get("json").kv.open(descriptor)
      assert.deepEqual({ ...(await second.loadAll()).tables.entries }, {})
      await second.putRecord("entries", "key", { count: 2 })
      assert.deepEqual({ ...(await second.loadAll()).tables.entries }, { key: { count: 2 } })
      await access(join(secondRoot, "probe.json"))
      await backend.dispose()

      await assert.rejects(second.loadAll(), /closed/i)
      assert.throws(() => storage.backend.get("json"))
      assert.equal(host.get("storage.backend.json"), undefined)
    } finally {
      await backend.dispose()
    }
  } finally {
    await hub.dispose()
  }
}

async function verifyLoaderProfile(host: Host, dir: string) {
  const { Loader } = await import(join(source, "vendor/loader/src/index.ts"))
  const fromSource = (path: string) => pathToFileURL(join(source, path)).href
  const profile = (root: string) => [
    { id: "storage", name: "./packages/storage/storage/src/index.ts", inject: ["loader"] },
    {
      id: "json",
      name: "./packages/storage/storage-json/src/index.ts",
      config: { root: { __jsExpr: JSON.stringify(root) } }
    }
  ]

  const mount = host.plugin(Loader, { baseUrl: fromSource("package.json") })
  try {
    await mount.await()
    const loader = host.get("loader") as InstanceType<typeof Loader>
    assert(loader, "the original DSH Loader must register its service")
    const { default: DefaultModel } = await import(join(source, "packages/core/agent-default-model/src/index.ts"))
    loader.builtins.model = DefaultModel
    const model = (name: string) => ({
      id: "model",
      name: "cordis:model",
      config: { provider: "fixture", model: name }
    })
    await loader.root.create(model("first"))
    const modelMount = loader.store.model.fiber
    await modelMount.await()
    const selection = host.get("agentDefaultModel") as InstanceType<typeof DefaultModel>
    assert.equal(selection.currentSelection().model, "first")
    await loader.store.model.update(model("second"))
    assert.equal(selection.currentSelection().model, "second")
    assert.equal(loader.store.model.fiber, modelMount)

    loader.builtins.patchProbe = {
      apply(ctx: BridgeContext.Context, config: { mode: string } = { mode: "default" }) {
        ctx.provide("patchProbe", config.mode)
      }
    }
    const probe = { id: "patch-probe", name: "cordis:patchProbe" }
    await loader.root.update([{ ...probe, config: { mode: "override" } }])
    await loader.store[probe.id].fiber.await()
    assert.equal(host.get("patchProbe"), "override")
    await loader.root.update([probe])
    await loader.store[probe.id].fiber.await()
    assert.equal(host.get("patchProbe"), "default")

    const initialDir = join(dir, "loader-first")
    await loader.root.update(profile(initialDir))
    const storageEntry = loader.store.storage?.fiber
    assert(
      storageEntry && Object.hasOwn(storageEntry.inject, "loader"),
      "the Loader must apply entry inject declarations"
    )
    const backend = loader.store.json?.fiber
    assert(backend, "the profile must mount the JSON backend")
    await backend.await()
    const storage = host.get("storage") as Storage
    assert(storage, "the profile must mount the storage service")
    const descriptor = { name: "probe", version: 1, tables: ["entries"], hasGlobal: false }
    const open = () => storage.backend.get("json").kv.open(descriptor)
    const first = await open()
    await first.putRecord("entries", "key", { count: 1 })
    await access(join(initialDir, "probe.json"))

    const updatedDir = join(dir, "loader-second")
    const updated = profile(updatedDir)
    await loader.root.update(updated)
    await backend.await()
    await assert.rejects(first.loadAll(), /closed/i)
    const second = await open()
    assert.deepEqual({ ...(await second.loadAll()).tables.entries }, {})
    await second.putRecord("entries", "key", { count: 2 })
    await access(join(updatedDir, "probe.json"))

    await loader.root.update(updated.filter(({ id }) => id !== "json"))
    await backend.await()
    await assert.rejects(second.loadAll(), /closed/i)
    assert.throws(() => storage.backend.get("json"))
    assert.equal(host.get("storage.backend.json"), undefined)
  } finally {
    await mount.dispose()
  }
  assert.equal(host.get("storage"), undefined)
  assert.equal(host.get("loader"), undefined)
}

async function verifyLoaderRealms(host: Host) {
  const { Loader } = await import(join(source, "vendor/loader/src/index.ts"))
  const { Service } = await import("@deepseek-ai/cordis" as string)
  const mount = host.plugin(Loader)
  try {
    await mount.await()
    const loader = host.get("loader") as InstanceType<typeof Loader>
    const unloaded: Array<string> = []
    const modes = new Map<string, unknown>()
    const joined = Promise.withResolvers<void>()
    loader.builtins.provider = class extends Service {
      constructor(ctx: BridgeContext.Context) {
        super(ctx, "probe")
      }
      mode() {
        return this[Service.resolveIntercept]().mode
      }
    }
    loader.builtins.consumer = {
      inject: ["probe"],
      apply(ctx: BridgeContext.Context, name: string) {
        const probe = Reflect.get(ctx, "probe")
        modes.set(name, probe.mode())
        ctx.effect(() => () => {
          assert.equal(Reflect.get(ctx, "probe").mode(), name)
          unloaded.push(name)
        })
        if (name === "second") joined.resolve()
      }
    }
    const realm = (name: string) => ({ probe: name })
    await loader.root.create({ id: "provider", name: "cordis:provider", isolate: realm("first") })
    const provider = loader.store.provider
    await provider.fiber.await()
    for (const name of ["first", "second"]) {
      await loader.root.create({
        id: name,
        name: "cordis:consumer",
        config: name,
        isolate: realm(name),
        intercept: { probe: { mode: name } }
      })
      await loader.store[name].fiber.await()
    }
    assert.deepEqual([...modes], [["first", "first"]])
    assert.equal(host.get("probe"), undefined)

    await provider.update({ isolate: realm("second") })
    await joined.promise
    await loader.store.first.fiber.await()
    await loader.store.second.fiber.await()
    assert.deepEqual([...modes], [["first", "first"], ["second", "second"]])
    assert.deepEqual(unloaded, ["first"])
    await provider.fiber.dispose()
    assert.deepEqual(unloaded, ["first", "second"])
    assert.equal(loader.store.second.fiber.ctx.get("probe"), undefined)
  } finally {
    await mount.dispose()
  }
}

async function verifyReminder(host: Host) {
  const component = await import(join(source, "packages/guard/repeat-tool-reminder/src/index.ts"))
  const mount = host.plugin(component, { thresholds: [2] })
  try {
    await mount.await()
    const agent = {}
    const execution = { agent, name: "probe", arguments: {} }
    const proceed = { kind: "continue" }
    let executions = 0
    const postExecute = () =>
      host.waterfall("tools/post-execute", execution, {}, () => {
        executions++
        return Promise.resolve(proceed)
      })

    assert.deepEqual(await postExecute(), proceed)
    const reminder = await postExecute()
    assert.equal(reminder.kind, proceed.kind)
    assert.equal(reminder.additionalContexts.length, 1)
    assert.deepEqual(reminder.additionalContexts[0].source, {
      kind: "repeat-tool-reminder",
      form: "notice",
      summary: "probe × 2"
    })

    const enter = { kind: "enter", messages: [] }
    let steps = 0
    const step = await host.waterfall("agent/pre-step", { agent, messages: [{ source: { kind: "user" } }] }, () => {
      steps++
      return Promise.resolve(enter)
    })
    assert.deepEqual(step, enter)
    assert.equal(steps, 1)
    assert.deepEqual(await postExecute(), proceed)
    await mount.dispose()
    assert.deepEqual(await postExecute(), proceed)
    assert.equal(executions, 4)
  } finally {
    await mount.dispose()
  }
}

async function verifyScopedTimer(host: Host) {
  const { default: Timer } = await import(join(source, "vendor/timer/src/index.ts"))
  const { createScope, scopeTarget } = await import(join(source, "packages/core/scope/src/index.ts"))
  const timer = host.plugin(Timer)
  try {
    await timer.await()
    const key = {}
    const scoped = Promise.withResolvers<ReturnType<typeof createScope>>()
    const owner = host.plugin({
      inject: ["timer"],
      apply(ctx: BridgeContext.Context) {
        scoped.resolve(createScope(ctx, key))
      }
    })
    try {
      await owner.await()
      const { ctx, dispose } = await scoped.promise
      try {
        let calls = 0
        ctx.on("scope-probe", () => {
          calls++
        })
        await host.parallel(scopeTarget({}, {}), "scope-probe")
        assert.equal(calls, 0, "A listener must ignore events for another scope")
        await host.parallel(scopeTarget({}, key), "scope-probe")
        assert.equal(calls, 1)

        await ctx.timeout(0)
        const waiting = assert.rejects(ctx.timeout(30_000), /context has been disposed/i)
        await dispose()
        await waiting
        await host.parallel(scopeTarget({}, key), "scope-probe")
        assert.equal(calls, 1, "Disposing the scope removes the listener")
      } finally {
        await dispose()
      }
    } finally {
      await owner.dispose()
    }
  } finally {
    await timer.dispose()
  }
}

interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: {
    readonly type: "object"
    readonly properties: object
    readonly required?: ReadonlyArray<string>
  }
  readonly output: {
    readonly schema: { readonly type: "string" }
    readonly render: (args: unknown, value: string) => ReadonlyArray<{ type: "text"; text: string }>
  }
  readonly execute: (args: unknown, context: { signal: AbortSignal }) => Promise<string>
}

interface ToolRegistry {
  register(definition: ToolDefinition): () => void
  get(name: string, scope?: object): ToolDefinition | undefined
}

async function verifyScopedTools(host: Host, dir: string, target: "upstream" | "effect") {
  const { default: SessionData } = await import(join(source, "packages/session/session-data-persisted/src/index.ts"))
  const { default: Projections } = await import(join(source, "packages/session/session-projection/src/index.ts"))
  const { default: SystemPrompt } = await import(join(source, "packages/core/system-prompt/src/index.ts"))
  const { assertSupportedJsonSchema, default: Tools } = await import(join(source, "packages/core/tools/src/index.ts"))
  const { executeToolBatch, ToolExecutionPipeline } = await import(join(source, "packages/core/tools/src/pipeline.ts"))
  const { createScope, scopeChainOf, scopeOf } = await import(join(source, "packages/core/scope/src/index.ts"))
  const mounts: Array<Mount> = []
  try {
    const toolsMount = host.plugin(
      target === "effect"
        ? toolsPlugin({
          scopeOf,
          scopeChainOf,
          assertSupportedJsonSchema,
          runBatch: (ctx, batch, get) => executeToolBatch(batch, new ToolExecutionPipeline(ctx, { get }))
        })
        : Tools
    )
    mounts.push(toolsMount)
    await toolsMount.await()
    assert.equal(host.get("tools"), undefined, "Tools must wait for its injected services")
    if (target === "effect") assert.equal(host.get(EffectTools.key), undefined)
    for (const component of [SessionData, Projections, SystemPrompt]) {
      const mount = host.plugin(component)
      mounts.splice(1, 0, mount)
      await mount.await()
    }
    await toolsMount.await()
    const tools = host.get("tools") as ToolRegistry
    assert(tools, "Tools must become available after its injected services finish loading")

    const root = host.plugin(await import(join(source, "packages/core/tool-registry-native/src/index.ts")))
    mounts.unshift(root)
    await root.await()

    const upstreamPlugin = await import(join(source, "packages/skill/tool-workspace-dependencies/src/index.ts"))
    const payload = join(dir, "workspace-dependencies")
    const manifest = {
      desktopVersion: "1.0.0",
      platform: process.platform,
      arch: process.arch,
      python: "3.12.14",
      pythonPackages: { "python-docx": "1.2.0" }
    }
    const paths = upstreamPlugin.workspaceDependencyPaths(payload, manifest)
    await mkdir(dirname(paths.python), { recursive: true })
    await mkdir(paths.pythonPackages, { recursive: true })
    await writeFile(paths.python, "fixture")
    await writeFile(join(payload, "runtime.json"), JSON.stringify(manifest))

    const upstreamMount = host.plugin(upstreamPlugin, { source: payload })
    const upstreamToolName = "load_workspace_dependencies"
    const dshTools = tools as InstanceType<typeof Tools>
    const effectTools = target === "effect" ? host.get(EffectTools.key) as typeof EffectTools.Service : undefined
    if (target === "effect") assert(effectTools, "the replacement must provide the Effect Tools service")
    try {
      await upstreamMount.await()
      assert(dshTools.getAll().some((definition: { name: string }) => definition.name === upstreamToolName))
      const result = await dshTools.execute({
        signal: new AbortController().signal,
        calls: [
          { type: "tool-call", id: "upstream-ok", name: upstreamToolName, arguments: "{}" },
          { type: "tool-call", id: "upstream-invalid", name: upstreamToolName, arguments: "[]" }
        ]
      })
      assert.equal(result.results[0].result.value.python, paths.python)
      assert.equal(result.results[1].result.isError, true)
      if (effectTools !== undefined) {
        assert((await Effect.runPromise(effectTools.list)).some(({ name }) => name === upstreamToolName))
        assert.deepEqual(await Effect.runPromise(effectTools.execute(upstreamToolName, {})), paths)
      }
    } finally {
      await upstreamMount.dispose()
    }
    assert.equal(tools.get(upstreamToolName), undefined)
    if (effectTools !== undefined) {
      assert.equal((await Effect.runPromise(effectTools.list)).some(({ name }) => name === upstreamToolName), false)
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        yield* effectTools.register({
          name: "uppercase",
          description: "Convert text to uppercase",
          inputSchema: Schema.Struct({ text: Schema.String }).pipe(
            Schema.toStandardSchemaV1,
            Schema.toStandardJSONSchemaV1
          ),
          run: ({ text }) => Effect.succeed(text.toUpperCase())
        })
        assert(dshTools.get("uppercase"))
        const result = yield* Effect.promise<{ results: Array<{ result: { value: unknown } }> }>((signal) =>
          dshTools.execute({
            signal,
            calls: [{ type: "tool-call", id: "effect-tool", name: "uppercase", arguments: "{\"text\":\"hello\"}" }]
          })
        )
        assert.equal(result.results[0]?.result.value, "HELLO")
      })))
      assert.equal(dshTools.get("uppercase"), undefined)
    }

    const observed: Array<string> = []
    const stop = host.on("tools/result", (execution) => {
      observed.push(execution.callId)
    })
    const stopFailing = host.on("tools/result", () => {
      throw new Error("probe observer failure")
    }, { prepend: true })
    const unregisterEcho = tools.register({
      name: "echo",
      description: "Echo a fixed string",
      parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
      execute: async (args) => {
        assert(args && typeof args === "object" && "text" in args && typeof args.text === "string")
        return args.text
      }
    })
    try {
      const batch = await (tools as InstanceType<typeof Tools>).execute({
        signal: new AbortController().signal,
        calls: [
          { type: "tool-call", id: "ok", name: "echo", arguments: "{\"text\":\"hello\"}" },
          { type: "tool-call", id: "invalid", name: "echo", arguments: "{invalid" }
        ]
      })
      assert.deepEqual(
        batch.results.map((
          item: { callId: string; result: { isError: boolean } }
        ) => [item.callId, item.result.isError]),
        [["ok", false], ["invalid", true]]
      )
      assert.equal(batch.results[0].result.value, "hello")
      assert.deepEqual([...observed].sort(), ["invalid", "ok"])
    } finally {
      unregisterEcho()
      await stopFailing()
      await stop()
    }

    const key = {}
    const scoped = Promise.withResolvers<ReturnType<typeof createScope>>()
    const owner = host.plugin({
      inject: ["tools"],
      apply(ctx: BridgeContext.Context) {
        scoped.resolve(createScope(ctx, key))
      }
    })
    mounts.unshift(owner)
    await owner.await()
    const { ctx, dispose } = await scoped.promise
    const tool = (name: string, description: string): ToolDefinition => ({
      name,
      description,
      parameters: { type: "object", properties: {} },
      output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
      execute: () => Promise.resolve(description)
    })

    const unregister = tools.register(tool("probe", "global"))
    try {
      try {
        assert.equal(tools.get("probe", key)?.description, "global")
        ctx.tools.restrict({ allow: [] })
        assert.equal(tools.get("probe", key), undefined)
        ctx.tools.register(tool("probe", "scoped"))
        ctx.tools.register(tool("scope-only", "private"))
        assert.equal(tools.get("probe")?.description, "global")
        assert.equal(tools.get("probe", key)?.description, "scoped")
        assert.equal(
          await tools.get("scope-only", key)?.execute({}, { signal: new AbortController().signal }),
          "private"
        )
        assert.equal(tools.get("scope-only", {}), undefined)
      } finally {
        await dispose()
      }
      assert.equal(tools.get("scope-only", key), undefined)
      assert.equal(tools.get("probe", key)?.description, "global")
    } finally {
      unregister()
    }
    assert.equal(tools.get("probe"), undefined)

    if (effectTools !== undefined) {
      const unregister = tools.register(tool("root-owned", "registered from the root"))
      assert((await Effect.runPromise(effectTools.list)).some(({ name }) => name === "root-owned"))
      await toolsMount.dispose()
      assert.equal(host.get("tools"), undefined)
      assert.equal(host.get(EffectTools.key), undefined)
      assert.equal((await Effect.runPromise(effectTools.list)).some(({ name }) => name === "root-owned"), false)
      await unregister()
    }
  } finally {
    for (const mount of mounts) await mount.dispose()
  }
}

async function verify(target: "upstream" | "effect") {
  const dir = await mkdtemp(join(tmpdir(), "cordis-dsh-"))
  const scope = Effect.runSync(Scope.make())
  try {
    const host: Host = target === "upstream"
      ? new (await import(join(source, "vendor/cordis/src/index.ts"))).Context()
      : await Effect.runPromise(
        App.launch(Plugin.mergeAll(), { name: "root" }).pipe(
          Effect.flatMap(BridgeContext.from),
          Effect.provideService(Scope.Scope, scope)
        )
      )
    await verifyStorage(host, dir)
    await verifyReminder(host)
    await verifyScopedTimer(host)
    await verifyScopedTools(host, dir, target)
    await verifyLoaderProfile(host, dir)
    await verifyLoaderRealms(host)
  } finally {
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

if (target === "upstream" || target === "effect") {
  await verify(target)
  process.stdout.write(
    `${target} passed storage, repeat-tool-reminder, scoped timer, scoped tools, and Loader profile checks\n`
  )
} else {
  const configDir = await mkdtemp(join(tmpdir(), "cordis-dsh-resolver-"))
  try {
    const config = join(configDir, "tsconfig.json")
    for (const host of ["upstream", "effect"]) {
      const paths = {
        "@deepseek-ai/cordis": [
          host === "upstream"
            ? join(source, "vendor/cordis/src/index.ts")
            : resolve(import.meta.dir, "../../../packages/core/src/bridge/index.ts")
        ],
        "@deepseek-ai/cosmokit": [join(source, "vendor/cosmokit/src/index.ts")],
        "@deepseek-ai/schemastery": [join(source, "vendor/schemastery/src/index.ts")],
        "@deepseek-ai/dsh-storage": [join(source, "packages/storage/storage/src/index.ts")],
        "@deepseek-ai/dsh-scope": [join(source, "packages/core/scope/src/index.ts")],
        "@deepseek-ai/dsh-session-data": [join(source, "packages/core/session-data/src/index.ts")],
        "@deepseek-ai/dsh-session-store": [join(source, "packages/core/session-store/src/index.ts")],
        "@deepseek-ai/dsh-session-persistence": [join(source, "packages/session/session-persistence/src/index.ts")],
        "@deepseek-ai/dsh-session": [join(source, "packages/core/session/src/index.ts")],
        "@deepseek-ai/dsh-llm": [join(source, "packages/llm/llm/src/index.ts")],
        "@deepseek-ai/dsh-typert-protocol": [join(source, "packages/typert/protocol/src/index.ts")],
        "@deepseek-ai/dsh-brand": [join(source, "packages/util/brand/src/index.ts")],
        "@deepseek-ai/dsh-error": [join(source, "packages/util/error/src/index.ts")],
        "@deepseek-ai/dsh-timeout": [join(source, "packages/util/timeout/src/index.ts")],
        "@deepseek-ai/dsh-util-crypto": [join(source, "packages/util/crypto/src/index.ts")],
        "@deepseek-ai/dsh-tools": [join(source, "packages/core/tools/src/index.ts")],
        "@deepseek-ai/dsh-tools/pipeline": [join(source, "packages/core/tools/src/pipeline.ts")],
        "@deepseek-ai/dsh-util-values": [join(source, "packages/util/values/src/index.ts")]
      }
      await writeFile(config, JSON.stringify({ compilerOptions: { paths } }))
      const result = spawnSync({
        cmd: [process.execPath, "run", "--tsconfig-override", config, import.meta.path, source, host],
        stdout: "inherit",
        stderr: "inherit",
        timeout: 15_000
      })
      assert.equal(result.exitCode, 0, `DSH compatibility check failed for ${host}`)
    }
  } finally {
    await rm(configDir, { recursive: true, force: true })
  }
}
