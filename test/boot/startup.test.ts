import { boot, bootDsh } from "@etsc/app-boot"
import { layer, reloadProfile, resolvePackageDirs } from "@etsc/loader"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

test("a failed startup releases resources before returning the error to a still-running host", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".profile-"))
  try {
    const plugin = join(dir, "node_modules", "boot-probe")
    const marker = join(dir, "lifecycle")
    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "boot-probe": "1.0.0" } }))
    writeFileSync(join(dir, "profile.toml"), "[[plugins]]\nid = 'probe'\nname = 'boot-probe'\n")
    writeFileSync(join(plugin, "package.json"), JSON.stringify({ main: "./index.ts" }))
    writeFileSync(
      join(plugin, "index.ts"),
      `import { Plugin } from "@etsc/core"
import { Effect } from "effect"
import { writeFileSync } from "node:fs"

const Ready = Plugin.service("boot-probe/ready")()
export const plugin = () => Plugin.mergeAll(
  Plugin.effect(Ready, function*() {
    yield* Effect.acquireRelease(
      Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "started")),
      () => Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "released"))
    )
    return true
  }),
  Plugin.gen([Ready], function*() {
    yield* Effect.fail(new Error("probe rejected startup"))
  })
)
`
    )

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(boot({ profileDir: dir }))
      expect(error._tag).toBe("ChildFailed")
      expect(readFileSync(marker, "utf8")).toBe("released")
    })))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test.each(["ready", "failed", "exited"])("signals DSH startup outcome to the plugin (%s)", async (outcome) => {
  const dir = mkdtempSync(join(import.meta.dir, ".profile-"))
  try {
    const plugin = join(dir, "node_modules", "boot-probe")
    const marker = join(dir, "lifecycle")
    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "boot-probe": "1.0.0" } }))
    writeFileSync(join(dir, "cordis.yml"), "- id: probe\n  name: boot-probe\n")
    writeFileSync(join(plugin, "package.json"), JSON.stringify({ main: "./index.ts" }))
    writeFileSync(
      join(plugin, "index.ts"),
      `import { appendFileSync } from "node:fs"
const record = (event) => appendFileSync(${JSON.stringify(marker)}, event + "\\n")
export const inject = ["cmdlineArgs", "profileContext", "loader"]
export function apply(ctx) {
  record(ctx.profileContext.name)
  const [outcome] = ctx.cmdlineArgs.get()
  const appReady = ctx.get("appReady")
  const appExit = ctx.get("appExit")
  ctx.effect(() => () => {
    record("disposed")
  })
  const cancel = appReady.onReady(() => record("cancelled listener fired"))
  cancel()
  ctx.effect(() => appReady.onReady(() => {
    record("ready")
    appExit(0)
    appExit(1)
  }))
  ctx.loader.await().then(() => record("settled"), () => record("rejected"))
  if (outcome === "failed") throw new Error("startup probe failed")
  if (outcome === "exited") appExit(23)
}
`
    )

    const options = { profileDir: dir, name: "probe-profile", args: [outcome], dshHome: join(dir, "home") }
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      if (outcome === "ready") {
        const profile = yield* bootDsh(options)
        expect(yield* profile.awaitExit.pipe(Effect.timeout("1 second"))).toBe(0)
      } else {
        const error = yield* Effect.flip(boot({ ...options, format: "dsh" }))
        if (outcome === "exited") expect(error).toMatchObject({ _tag: "DshStartupExit", code: 23 })
        else expect(error._tag).toBe("ChildFailed")
      }
    })))

    const events = readFileSync(marker, "utf8").trim().split("\n")
    expect(events.toSorted()).toEqual(
      (outcome === "ready"
        ? ["probe-profile", "ready", "settled", "disposed"]
        : ["probe-profile", "rejected", "disposed"])
        .toSorted()
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("DSH loader discovers profile entries during activation and reconciles their lifecycle events", async () => {
  const dir = mkdtempSync(join(import.meta.dir, ".profile-"))
  try {
    const packages = {
      "discovery-probe": `
export const inject = ["loader"]
export function apply(ctx) {
  const rows = () => [...ctx.loader.entries()]
  const initial = rows().map(({ id }) => id)
  const events = []
  ctx.on("internal/plugin", (fiber) => {
    if (fiber.entry?.options.name !== "contributor") return
    events.push({ id: fiber.entry.id, visible: rows().some((row) => row === fiber.entry) })
  })
  ctx.plugin({ name: "contributor", apply() {} })
  ctx.provide("discoveryProbe", { initial, events, get current() { return rows().map(({ id }) => id) } })
}
`,
      contributor: `
export function apply(_ctx, config) {
  if (config?.fail) throw new Error("contributor failed to activate")
}
`
    }
    for (const [name, code] of Object.entries(packages)) {
      const pkg = join(dir, "node_modules", name)
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, main: "./index.mjs" }))
      writeFileSync(join(pkg, "index.mjs"), code)
    }
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        dependencies: { "discovery-probe": "1.0.0", contributor: "1.0.0" }
      })
    )
    writeFileSync(join(dir, "cordis.yml"), "- id: first\n  name: contributor\n- id: probe\n  name: discovery-probe\n")

    await Effect.runPromise(Effect.scoped(
      Effect.gen(function*() {
        const loaded = yield* bootDsh({ profileDir: dir, dshHome: join(dir, "home") })
        const probe = loaded.launched.cordis.get("discoveryProbe")
        expect(probe).toMatchObject({ initial: ["first", "probe"], current: ["first", "probe"], events: [] })

        const packageDirs = yield* resolvePackageDirs({ profileDir: dir, installAnchor: join(dir, "package.json") })
        const first = { id: "first", name: "contributor" }
        const second = { id: "second", name: "contributor" }
        const observer = { id: "probe", name: "discovery-probe" }
        const added = yield* reloadProfile(loaded, { base: [first, observer, second], layers: [], packageDirs })
        expect(probe).toMatchObject({
          current: ["first", "probe", "second"],
          events: [{ id: "second", visible: true }]
        })

        const rolledBack = yield* reloadProfile(added, {
          base: [observer, { ...second, config: { fail: true } }],
          layers: [],
          packageDirs
        })
        expect(rolledBack.rolledBack).toMatchObject([{ id: "second", restored: true }])
        const rollbackEvents = [
          { id: "second", visible: true },
          { id: "first", visible: false },
          { id: "second", visible: false },
          { id: "second", visible: true },
          { id: "second", visible: false },
          { id: "second", visible: true }
        ]
        expect(probe).toMatchObject({
          current: ["probe", "second"],
          events: rollbackEvents
        })

        yield* reloadProfile(rolledBack, { base: [observer], layers: [], packageDirs })
        expect(probe).toMatchObject({
          current: ["probe"],
          events: [...rollbackEvents, { id: "second", visible: false }]
        })
      }).pipe(Effect.provide(layer))
    ))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
