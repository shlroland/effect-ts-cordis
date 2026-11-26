import { spawnSync } from "bun"
import { Effect, Exit, Scope } from "effect"
import assert from "node:assert/strict"
import { access, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as BridgeContext from "../../../src/bridge/Context.ts"
import type { CordisComponent } from "../../../src/bridge/internal/pluginEntry.ts"

const [checkout, target] = process.argv.slice(2)
assert(checkout, "Usage: bun test/compat/dsh/smoke.ts <DSH checkout>")
const source = resolve(checkout)

interface Mount {
  await(): Promise<unknown>
  update(config: { root: string }): unknown
  dispose(): Promise<void>
}

interface Host extends Pick<BridgeContext.Context, "get" | "waterfall"> {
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

async function verify(target: "upstream" | "effect") {
  const dir = await mkdtemp(join(tmpdir(), "cordis-dsh-"))
  const scope = Effect.runSync(Scope.make())
  try {
    const host: Host = target === "upstream"
      ? new (await import(join(source, "vendor/cordis/src/index.ts"))).Context()
      : await Effect.runPromise(BridgeContext.make.pipe(Effect.provideService(Scope.Scope, scope)))
    await verifyStorage(host, dir)
    await verifyReminder(host)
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
  process.stdout.write(`${target} passed storage lifecycle and repeat-tool-reminder event checks\n`)
} else {
  const configDir = await mkdtemp(join(tmpdir(), "cordis-dsh-resolver-"))
  try {
    const config = join(configDir, "tsconfig.json")
    for (const host of ["upstream", "effect"]) {
      const paths = {
        "@deepseek-ai/cordis": [
          host === "upstream"
            ? join(source, "vendor/cordis/src/index.ts")
            : resolve(import.meta.dir, "../../../src/bridge/index.ts")
        ],
        "@deepseek-ai/cosmokit": [join(source, "vendor/cosmokit/src/index.ts")],
        "@deepseek-ai/schemastery": [join(source, "vendor/schemastery/src/index.ts")],
        "@deepseek-ai/dsh-storage": [join(source, "packages/storage/storage/src/index.ts")],
        "@deepseek-ai/dsh-llm": [join(source, "packages/llm/llm/src/index.ts")],
        "@deepseek-ai/dsh-typert-protocol": [join(source, "packages/typert/protocol/src/index.ts")],
        "@deepseek-ai/dsh-brand": [join(source, "packages/util/brand/src/index.ts")],
        "@deepseek-ai/dsh-error": [join(source, "packages/util/error/src/index.ts")],
        "@deepseek-ai/dsh-timeout": [join(source, "packages/util/timeout/src/index.ts")],
        "@deepseek-ai/dsh-util-crypto": [join(source, "packages/util/crypto/src/index.ts")],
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
