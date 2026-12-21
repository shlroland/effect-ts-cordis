import { Plugin } from "@etsc/core"
import { layer, loadProfile, type PluginFactory, readProfileLayers, type ResolvedEntry } from "@etsc/loader"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Predicate } from "effect"
import { join } from "node:path"

// `fake-web` stands in for a web profile until a real one exists. `dsh-base` is the unmodified upstream patch,
// so this proves the host reads the real file. It does not prove a web profile works.
const fixtures = join(import.meta.dir, "fixtures")
const profileDir = join(fixtures, "fake-web")
const resolveBundle = (packageName: string) =>
  packageName === "@deepseek-ai/dsh-base" ? join(fixtures, "dsh-base") : undefined

const UPSTREAM_ROWS = 104

// Rows the expressions in the upstream patch touch, keyed by the upstream package name.
const mounted = [
  "@deepseek-ai/dsh-plugin-manager",
  "@deepseek-ai/dsh-hmr",
  "@deepseek-ai/dsh-config-editor",
  "@deepseek-ai/dsh-settings",
  "@deepseek-ai/dsh-deepseek-account",
  "@deepseek-ai/dsh-session-persistence-jsonl",
  "@deepseek-ai/dsh-storage-json",
  "@deepseek-ai/dsh-session-telemetry-otel",
  "@deepseek-ai/dsh-sandbox-policy",
  "@deepseek-ai/dsh-user-approval",
  "@deepseek-ai/dsh-bash-sandbox",
  "@deepseek-ai/dsh-pwsh-sandbox",
  "@deepseek-ai/dsh-tool-bash",
  "@deepseek-ai/dsh-tool-pwsh",
  "@deepseek-ai/dsh-fs-observation-policy"
]

/** `name` is what the profile reports about itself. Omit it for a profile that reports nothing. */
const load = (name?: string) => {
  const seen = new Map<string, ResolvedEntry>()
  const catalog = new Map<string, PluginFactory>(mounted.map((name) => [name, (entry: ResolvedEntry) => {
    seen.set(entry.id, entry)
    return Plugin.mergeAll()
  }]))
  return Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const profile = yield* readProfileLayers({ dir: profileDir, resolveBundle })
      expect(profile.skipped).toEqual([])
      const loaded = yield* loadProfile({
        name: "fake-web",
        layers: profile.layers,
        catalog,
        dshHome: "/fake/dsh",
        ...(Predicate.isUndefined(name) ? {} : { profileContext: { name, dir: profileDir } })
      })
      return { seen, entries: loaded.entries, unknown: loaded.unknown, warnings: loaded.warnings }
    })).pipe(Effect.provide(layer))
  )
}

const env = (name: string, value: string | undefined) => {
  const before = process.env[name]
  if (Predicate.isUndefined(value)) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
  return () => {
    if (Predicate.isUndefined(before)) {
      delete process.env[name]
    } else {
      process.env[name] = before
    }
  }
}

const restore: Array<() => void> = []
afterEach(() => {
  while (restore.length > 0) {
    restore.pop()?.()
  }
})

describe("fake-web profile over the upstream dsh-base patch", () => {
  test("composes every upstream row without warnings", async () => {
    const { entries, warnings } = await load("fake-web")

    expect(entries).toHaveLength(UPSTREAM_ROWS)
    expect(warnings).toEqual([])
  })

  test("resolves home paths and process values in config", async () => {
    restore.push(
      env("DSH_PERMISSION_MODE", undefined),
      env("DSH_TELEMETRY_MODE", undefined),
      env("DSH_TELEMETRY_OTLP_URL", undefined)
    )
    const { seen } = await load("fake-web")

    expect(seen.get("session-persistence-jsonl")?.config).toEqual({ root: "/fake/dsh/sessions" })
    expect(seen.get("storage-json")?.config).toEqual({ root: "/fake/dsh/storages" })
    expect(seen.get("sandbox-policy")?.config).toEqual({ mode: "workspace-write", workspaceRoot: process.cwd() })
    expect(seen.get("approval")?.config).toEqual({ policy: "ask" })
    expect(seen.get("session-telemetry-otel")?.config).toMatchObject({
      mode: "FEEDBACK_ONLY",
      exporter: { url: "https://dsh-otel-collector.deepseeksvc.com/v1/logs", compression: "gzip" }
    })
  })

  test("follows DSH_PERMISSION_MODE and DSH_TELEMETRY_OTLP_URL", async () => {
    restore.push(env("DSH_PERMISSION_MODE", "danger-full-access"), env("DSH_TELEMETRY_OTLP_URL", "http://local/logs"))
    const { seen } = await load("fake-web")

    expect(seen.get("sandbox-policy")?.config).toMatchObject({ mode: "danger-full-access" })
    expect(seen.get("approval")?.config).toEqual({ policy: "never" })
    expect(seen.get("session-telemetry-otel")?.config).toMatchObject({ exporter: { url: "http://local/logs" } })
  })

  test("mounts the profile-only rows when a profile context exists, and not otherwise", async () => {
    const profileOnly = ["plugin-manager", "hmr", "config-editor", "settings"]

    const withContext = await load("fake-web")
    expect(profileOnly.filter((id) => withContext.seen.has(id))).toEqual(profileOnly)

    const without = await load()
    expect(profileOnly.filter((id) => without.seen.has(id))).toEqual([])
  })

  test("takes the desktop branch only for a desktop profile", async () => {
    expect((await load("fake-web")).seen.get("deepseek-account")?.config).toEqual({ desktopPlatform: null })

    const desktop = ["darwin", "win32", "linux"].includes(process.platform) ? process.platform : null
    expect((await load("desktop")).seen.get("deepseek-account")?.config).toEqual({ desktopPlatform: desktop })
  })

  test("picks one shell stack by platform and drops statically disabled rows", async () => {
    const { seen, unknown } = await load("fake-web")
    const posix = process.platform !== "win32"

    expect(seen.has("bash-sandbox")).toBe(posix)
    expect(seen.has("tool-bash")).toBe(posix)
    expect(seen.has("pwsh-sandbox")).toBe(!posix)
    expect(seen.has("tool-pwsh")).toBe(!posix)
    expect(seen.has("fs-observation-policy")).toBe(false)
    expect(unknown.some((entry) => entry.id === "fs-observation-policy")).toBe(false)
  })

  test("reports the rest of dsh-base as unknown plugins", async () => {
    const { seen, unknown } = await load("fake-web")

    expect(unknown.length).toBeGreaterThan(0)
    expect(unknown.some((entry) => entry.id === "session")).toBe(true)
    expect(unknown.some((entry) => seen.has(entry.id))).toBe(false)
  })
})
