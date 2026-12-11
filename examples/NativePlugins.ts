import { Database as SQLite } from "bun:sqlite"
import { Effect, Schema } from "effect"
import * as Plugin from "../packages/core/src/engine/Plugin.ts"

export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  operation: Schema.Literals(["open", "query"]),
  cause: Schema.Defect()
}) {}

export const Database = Plugin.service("database")<{
  readonly query: (sql: string) => Effect.Effect<string, DatabaseError>
}>()

export const Bot = Plugin.service("bot")<{
  readonly ping: () => Effect.Effect<string, DatabaseError>
}>()

const decodeRow = Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }))

export const DatabaseLive = Plugin.effect(Database, function*() {
  const connection = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new SQLite(":memory:"),
      catch: (cause) => new DatabaseError({ operation: "open", cause })
    }),
    (connection) => Effect.sync(() => connection.close())
  )

  return Database.of({
    query: (sql) =>
      Effect.try({
        try: () => decodeRow(connection.query(sql).get()),
        catch: (cause) => new DatabaseError({ operation: "query", cause })
      }).pipe(Effect.map((row) => row.value))
  })
})

export const BotLive = Plugin.effect(Bot, [Database], function*() {
  const database = yield* Database
  return Bot.of({ ping: () => database.query("SELECT 'pong' AS value") })
})
