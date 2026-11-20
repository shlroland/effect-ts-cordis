/**
 * Compile-only cover checks for Plugin.gen / effect.
 * Loaded by `tsc --noEmit`; not executed by bun test.
 */
import { Effect } from "effect"
import { effect, gen, service } from "../../src/engine/plugin/internal/core.ts"

interface Db {
  readonly query: (sql: string) => string
}

interface Log {
  readonly info: (msg: string) => void
}

const Database = service<Db>("database")
const Logger = service<Log>("logger")

// Covered: R ⊆ Ids
gen([Database, Logger], function*() {
  yield* Effect.log("boot")
  yield* Database
  yield* Logger
  return "ok" as const
})

// Extra requires allowed under cover
gen([Database, Logger], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error cover: Database used but not listed in requires
gen([], function*() {
  yield* Database
  return "ok" as const
})

// @ts-expect-error cover: Logger missing from requires
gen([Database], function*() {
  yield* Database
  yield* Logger
  return "ok" as const
})

effect(Database, [Logger], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})

// @ts-expect-error cover: Logger required by body but omitted
effect(Database, [], function*() {
  yield* Logger
  return { query: (sql: string) => sql }
})
