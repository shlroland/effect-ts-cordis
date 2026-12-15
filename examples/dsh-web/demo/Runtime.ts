import { Cordis, Events, Plugin, Registry } from "@etsc/core"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Ping, PingLive } from "./Ping.ts"

// The official bundles are installed separately. Describe just the DSH services this plugin consumes.
const AgentPresets = Plugin.service("agentPresets")<{
  compositionInventory(): Promise<
    ReadonlyArray<{
      id: string
      isDefault: boolean
      broken?: string
      rows: ReadonlyArray<{ moduleName: string; enabled: boolean | "conditional"; fiberState?: number }>
    }>
  >
}>()

const Loader = Plugin.service("loader")<{
  entries(): Iterable<{ options: { name: string }; fiber?: { state: number } }>
}>()

const WebServer = Plugin.service("webServer")<{
  register(route: {
    kind: "exact"
    path: string
    auth: "required"
    handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  }): () => void
}>()

interface WebEvents {
  // The Cordis bridge packs multi-argument emits as { args: [table, peer] }.
  "webserver/index-inject": Events.EventSpec<{ args: [Array<object>, unknown] }, never>
}

const asset = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8")

const WebPanel = Plugin.service("etscWebPanel")<boolean>()

const dependencies = Plugin.dependencies({ Ping, AgentPresets, Loader, WebServer })

const panel = Plugin.effect(WebPanel, dependencies, function*(services) {
  const ping = yield* services.Ping
  const presets = yield* services.AgentPresets
  const loader = yield* services.Loader
  const server = yield* services.WebServer
  const registry = yield* Registry.Registry
  const events = yield* Events.as<WebEvents>()
  const run = Effect.runPromiseWith(yield* Effect.context<never>())
  const source = asset("Ping.ts")
  const injections = [
    { kind: "style", text: asset("Runtime.css") },
    { kind: "html", placement: "body", html: asset("Runtime.html") },
    { kind: "script", placement: "body", text: asset("Runtime.js") }
  ]
  yield* events.on("webserver/index-inject", ({ args: [table] }) =>
    Effect.sync(() => {
      table.push(...injections)
    }))

  // DSH's inventory waits for the loader to settle. Read it only on a browser request, after activation.
  const snapshot = Effect.gen(function*() {
    const compositions = yield* Effect.promise(() => presets.compositionInventory())
    const hosts = Array.from(loader.entries()).filter((entry) => entry.fiber?.state === Cordis.FiberState.ACTIVE)
    return {
      plugin: {
        name: ping.instance.name,
        id: ping.instance.id,
        status: yield* ping.instance.status,
        startedAt: ping.startedAt,
        source
      },
      hosts: hosts.map((entry) => entry.options.name),
      revision: registry.currentRevision?.(),
      presets: compositions.map(({ id, isDefault, broken, rows }) => ({
        id,
        isDefault,
        ready: broken === undefined,
        modules: rows.filter((row) => row.enabled === true && row.fiberState === Cordis.FiberState.ACTIVE)
          .map((row) => row.moduleName)
      }))
    }
  })

  const route = (method: "GET" | "POST", path: string, reply: Effect.Effect<unknown>) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        server.register({
          kind: "exact",
          path,
          auth: "required",
          async handler(request, response) {
            if (request.method !== method) {
              response.writeHead(405, { Allow: method }).end()
              return
            }
            const result = JSON.stringify(await run(reply))
            response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
            response.end(result)
          }
        })
      ),
      (remove) => Effect.sync(remove)
    )

  yield* route("GET", "/etsc/runtime", snapshot)
  yield* route("POST", "/etsc/ping", ping.ping)
  yield* Effect.logInfo(`ETSC · @etsc/core · ${ping.instance.name} #${ping.instance.id} · DSH WebUI`)
  return true
})

export const runtimeDemo = Plugin.mergeAll(PingLive, panel)
