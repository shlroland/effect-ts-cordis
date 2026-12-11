import { Plugin } from "@etsc/core"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const HotRoom = Plugin.service("hot-room")<{ readonly version: string }>()

const header = [
  "import { Plugin } from \"@etsc/core\"",
  "const HotRoom = Plugin.service(\"hot-room\")()"
]

const source = (...lines: ReadonlyArray<string>) => [...header, ...lines].join("\n") + "\n"

/** A plugin that activates and reports `version`. */
export const versioned = (version: string) =>
  source(
    `export const plugin = () => Plugin.effect(HotRoom, function*() { return { version: ${JSON.stringify(version)} } })`
  )

/** A plugin that imports cleanly and then throws while it activates. */
export const failsToActivate = () =>
  source("export const plugin = () => Plugin.effect(HotRoom, function*() { throw new Error(\"activation failed\") })")

/** A module that cannot be imported. */
export const failsToImport = () => source("export const plugin = (")

/**
 * A DSH component, `export function apply(ctx, config)`. It logs its start to `globalThis.__dshLog`, and a disposer
 * registered with `ctx.effect` logs its stop, so a test can see the order of mount and unmount.
 */
export const dshSource = (version: string) =>
  `export function apply(ctx, config) {
  const log = globalThis.__dshLog ??= []
  log.push("start:${version}")
  ctx.effect(() => () => { log.push("stop:${version}") })
}
`

/** A DSH component whose default export is a class. The constructor logs like `dshSource`. */
export const dshClassSource = (version: string) =>
  `export default class Probe {
  constructor(ctx) {
    const log = globalThis.__dshLog ??= []
    log.push("start:${version}")
    ctx.effect(() => () => { log.push("stop:${version}") })
  }
}
`

/** A DSH component whose default export is an `{ apply }` object. */
export const dshObjectSource = (version: string) =>
  `export default {
  apply(ctx) {
    const log = globalThis.__dshLog ??= []
    log.push("start:${version}")
    ctx.effect(() => () => { log.push("stop:${version}") })
  }
}
`

/** A named class and nothing else. DSH does not treat that as a plugin. */
export const dshNamedClassSource = `export class Probe {}
`

/** A DSH component whose `apply` logs and then throws, so its activation fails. */
export const dshFailingSource = `export function apply(ctx, config) {
  globalThis.__dshLog.push("start:bad")
  throw new Error("activation failed")
}
`

/** A plugin whose version comes from `spec`, a path outside the package. */
export const readsOutside = (spec: string) =>
  [
    `import { label } from ${JSON.stringify(spec)}`,
    ...header,
    "export const plugin = () => Plugin.effect(HotRoom, function*() { return { version: label } })"
  ].join("\n") + "\n"

/** A plugin whose version comes from `./dep.ts`. */
export const readsDependency = () =>
  [
    "import { label } from \"./dep.ts\"",
    ...header,
    "export const plugin = () => Plugin.effect(HotRoom, function*() { return { version: label } })"
  ].join("\n") + "\n"

/** The contents of `dep.ts`, whose `label` `readsDependency` reports. */
export const dependencySource = (label: string) => `export const label = ${JSON.stringify(label)}\n`

export interface HotPackage {
  readonly dir: string
  readonly entry: string
  readonly dependency: string
  readonly write: (contents: string) => void
  readonly writeDependency: (contents: string) => void
  readonly remove: () => void
}

/**
 * A plugin package named `hot-room`. It is created inside the repo so `@etsc/core` resolves from it, and `remove` deletes
 * it.
 */
export const makeHotPackage = (initial: string): HotPackage => {
  const dir = mkdtempSync(join(import.meta.dir, ".hot-room-"))
  const entry = join(dir, "plugin.ts")
  const dependencyFile = join(dir, "dep.ts")
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hot-room", type: "module", main: "./plugin.ts" }))
  writeFileSync(entry, initial)
  writeFileSync(dependencyFile, dependencySource("d1"))
  return {
    dir,
    entry,
    dependency: dependencyFile,
    write: (contents) => writeFileSync(entry, contents),
    writeDependency: (contents) => writeFileSync(dependencyFile, contents),
    remove: () => rmSync(dir, { recursive: true, force: true })
  }
}
