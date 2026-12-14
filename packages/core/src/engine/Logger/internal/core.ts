import { Context, Effect, Predicate } from "effect"

/** Severity name. Higher {@link rank} is more verbose. */
export type LevelName = "error" | "warn" | "info" | "debug"

/**
 * Numeric severity. An exporter drops a record when its threshold is below this rank.
 * The default threshold is `info`, so `debug` is kept only when an exporter opts in.
 */
export const rank = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
} as const satisfies Record<LevelName, number>

/** One structured record. `sn` is the logger-wide sequence. */
export interface Entry {
  readonly sn: number
  readonly ts: number
  readonly name: string
  readonly type: LevelName
  readonly level: number
  readonly args: ReadonlyArray<unknown>
  readonly fiber?: WeakRef<object>
}

/** Sink. `levels[name]` wins over `levels.default`, then the record's own minimum. */
export interface Exporter {
  readonly levels?: Readonly<Record<string, number>> | undefined
  readonly export: (entry: Entry) => void
}

/** Fields the caller knows. The logger assigns `sn` and `ts`. */
export interface Write {
  readonly name: string
  readonly type: LevelName
  readonly level: number
  readonly args: ReadonlyArray<unknown>
  /** Used when an exporter has no `levels` entry. Defaults to {@link rank.info}. */
  readonly minimum?: number | undefined
  readonly fiber?: WeakRef<object> | undefined
}

/**
 * Process-wide log fan-out for one runtime.
 * The bounded `buffer` is the built-in exporter; other exporters share the same records.
 */
export interface Logger {
  readonly buffer: Array<Entry>
  bufferSize: number
  readonly exporters: Map<number, Exporter>
  readonly write: (input: Write) => Effect.Effect<void>
  readonly addExporter: (exporter: Exporter) => Effect.Effect<() => void>
}

export const Logger: Context.Service<Logger, Logger> = Context.Service(
  "effect-ts-cordis/Logger"
)

const retain = (buffer: Array<Entry>, entry: Entry, size: () => number) => {
  buffer.push(entry)
  const overflow = buffer.length - size()
  if (overflow === 1) {
    buffer.shift()
  } else if (overflow > 1) {
    buffer.splice(0, overflow)
  }
}

/** Fresh logger. The buffer exporter is installed immediately and keeps the newest `bufferSize` records. */
export const make = Effect.fnUntraced(function*(): Effect.fn.Return<Logger> {
  const buffer: Array<Entry> = []
  let bufferSize = 1000
  let sn = 0
  let exporterId = 0
  const exporters = new Map<number, Exporter>()
  const size = () => bufferSize
  exporters.set(++exporterId, { export: (entry) => retain(buffer, entry, size) })

  return {
    buffer,
    get bufferSize() {
      return bufferSize
    },
    set bufferSize(next: number) {
      bufferSize = next
    },
    exporters,
    write: Effect.fnUntraced(function*(input: Write) {
      const entry: Entry = {
        sn: ++sn,
        ts: Date.now(),
        name: input.name,
        type: input.type,
        level: input.level,
        args: input.args,
        ...(input.fiber !== undefined ? { fiber: input.fiber } : {})
      }
      for (const [exporterId, exporter] of exporters) {
        const report = (error: unknown) =>
          Effect.logWarning("Logger exporter failed", { exporterId, name: entry.name, error }).pipe(Effect.ignoreCause)
        const result = yield* Effect.sync(() => {
          const levels = exporter.levels
          const named = levels && Object.hasOwn(levels, input.name) ? levels[input.name] : undefined
          const fallback = levels && Object.hasOwn(levels, "default") ? levels.default : undefined
          const target = named ?? fallback ?? input.minimum ?? rank.info
          if (target < input.level) return
          const written: unknown = exporter.export(entry)
          return Predicate.isPromiseLike(written) ? Promise.resolve(written) : undefined
        }).pipe(Effect.catchDefect(report))
        // A callback assignable to () => void may still return a promise.
        if (result !== undefined) {
          yield* Effect.forkDetach(
            Effect.tryPromise({
              try: () => result,
              catch: (error) => error
            }).pipe(Effect.catch(report)),
            { startImmediately: true }
          )
        }
      }
    }),
    addExporter: (exporter) =>
      Effect.sync(() => {
        const id = ++exporterId
        exporters.set(id, exporter)
        return () => {
          exporters.delete(id)
        }
      })
  }
})
