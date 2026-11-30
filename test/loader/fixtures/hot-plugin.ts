import { Plugin } from "@etsc/core"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const HotRoom = Plugin.service<{ readonly version: string }>("hot-room")

const header = [
  "import { Plugin } from \"@etsc/core\"",
  "const HotRoom = Plugin.service(\"hot-room\")"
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
