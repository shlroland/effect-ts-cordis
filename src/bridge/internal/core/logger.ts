import { Effect } from "effect"
import type { Context } from "./types.ts"

type Level = "debug" | "info" | "warn" | "error"
type Log = { readonly ts: number; readonly name: string; readonly type: Level; readonly args: ReadonlyArray<unknown> }
type Exporter = { readonly export: (log: Log) => void; readonly levels?: Record<string, number> }

type Methods = Record<Level, (...args: Array<unknown>) => void>
export type Logger = Methods & ((name: string) => Methods) & {
  readonly exporter: (exporter: Exporter) => () => void | PromiseLike<void>
}

const listeners = new WeakMap<Logger, Set<Exporter>>()
const levels = { error: 1, warn: 2, info: 3, debug: 4 } satisfies Record<Level, number>

export function bindLogger(ctx: Context, source?: Logger): Logger {
  const exporters = source === undefined ? new Set<Exporter>() : listeners.get(source) ?? new Set<Exporter>()
  const named = (name: string): Methods => {
    const log = (type: Level) => (...args: Array<unknown>) => {
      const record = { ts: Date.now(), name, type, args }
      Effect.runSync(
        Effect.logWithLevel(
          type === "warn" ? "Warn" : type === "error" ? "Error" : type === "debug" ? "Debug" : "Info"
        )(...args).pipe(Effect.annotateLogs("logger", name))
      )
      for (const sink of exporters) {
        if (levels[type] <= (sink.levels?.[name] ?? sink.levels?.default ?? Infinity)) sink.export(record)
      }
    }
    return { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") }
  }
  const logger = Object.assign(named, named(ctx.fiber.name), {
    exporter: (sink: Exporter) =>
      ctx.effect(() => {
        exporters.add(sink)
        return () => {
          exporters.delete(sink)
        }
      })
  })
  listeners.set(logger, exporters)
  return logger
}
