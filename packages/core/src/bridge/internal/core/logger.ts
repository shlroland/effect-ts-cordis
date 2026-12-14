import { Effect } from "effect"
import * as KernelLogger from "../../../engine/Logger.ts"
import { Service, symbols } from "../service.ts"
import type { Context } from "./types.ts"

/** Cordis severity name. The ranks live on the kernel logger. */
export type LoggerType = KernelLogger.LevelName

export type LoggerMethod = (...args: Array<unknown>) => void

export const LoggerLevel = KernelLogger.rank

/** Cordis record. Same object the kernel writes. */
export type Message = KernelLogger.Entry

/** Cordis sink. `colors` is accepted and ignored; filtering and delivery are the kernel's. */
export interface Exporter {
  readonly colors?: number | false
  readonly levels?: Readonly<Record<string, number>>
  readonly export: (message: Message) => void
}

/** Named logger returned by `ctx.logger(name)`. */
export interface NamedLogger extends Record<LoggerType, LoggerMethod> {}

/**
 * Callable `ctx.logger`. Names and intercepts are resolved here.
 * Records, the buffer, and exporters are the kernel {@link KernelLogger.Logger}.
 */
export interface Logger extends NamedLogger {
  (name?: string): NamedLogger
  buffer: Array<Message>
  bufferSize: number
  exporters: Map<number, KernelLogger.Exporter>
  readonly exporter: (exporter: Exporter) => () => void | PromiseLike<void>
}

const hyphenate = (source: string): string =>
  source
    .replace(/([a-z\d])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z\d]+)/g, "$1-$2")
    .toLowerCase()

const isAggregateError = (error: Error): error is Error & { readonly errors: ReadonlyArray<Error> } =>
  Array.isArray((error as { readonly errors?: unknown }).errors)

interface Intercept {
  readonly name?: string
  readonly level?: number
}

interface LoggerHost {
  ctx: Context
  readonly [symbols.caller]?: Context
}

const resolveIntercept = (host: object): Intercept => {
  const resolve = (Service.prototype as unknown as Record<symbol, (this: object) => Intercept | undefined>)[
    symbols.resolveIntercept
  ]
  if (resolve === undefined) return {}
  return resolve.call(host) ?? {}
}

/** One named view. Each severity method writes one kernel record. */
class LogView {
  readonly name: string
  readonly level: number | undefined
  readonly meta: { readonly fiber?: WeakRef<object> }
  readonly error: LoggerMethod
  readonly info: LoggerMethod
  readonly warn: LoggerMethod
  readonly debug: LoggerMethod

  constructor(
    options: { readonly name: string; readonly level?: number; readonly meta?: { readonly fiber?: WeakRef<object> } },
    private readonly kernel: KernelLogger.Logger
  ) {
    this.name = options.name
    this.level = options.level
    this.meta = options.meta ?? {}
    this.error = this.method("error", LoggerLevel.error)
    this.info = this.method("info", LoggerLevel.info)
    this.warn = this.method("warn", LoggerLevel.warn)
    this.debug = this.method("debug", LoggerLevel.debug)
  }

  private method(type: LoggerType, level: number): LoggerMethod {
    const write = (args: Array<unknown>) => {
      const fiber = this.meta.fiber
      Effect.runSync(this.kernel.write({
        name: this.name,
        type,
        level,
        args,
        ...(this.level !== undefined ? { minimum: this.level } : {}),
        ...(fiber !== undefined ? { fiber } : {})
      }))
    }
    return (...args) => {
      const [head] = args
      if (args.length !== 1 || !(head instanceof Error)) return write(args)
      const ancestors = new Set<Error>()
      const visit = (value: unknown): void => {
        if (!(value instanceof Error)) return write([value])
        if (ancestors.has(value)) return
        ancestors.add(value)
        if (value.cause === undefined && isAggregateError(value) && value.errors.length > 0) {
          for (const error of value.errors) visit(error)
        } else {
          if (value.cause !== undefined) visit(value.cause)
          write([value])
        }
        ancestors.delete(value)
      }
      visit(head)
    }
  }
}

const wrappers = new WeakMap<Context, Logger>()

/** The Cordis callable for a context tree, backed by `kernel`. */
export const loggerFor = (root: Context, kernel: KernelLogger.Logger): Logger => {
  const existing = wrappers.get(root)
  if (existing !== undefined) return existing
  const created = createLogger(root, kernel)
  wrappers.set(root, created)
  return created
}

/** Replace the tree's Cordis callable (tests and `ctx.logger = …`). The kernel is unchanged. */
export const replaceLogger = (root: Context, source: Logger): void => {
  wrappers.set(root, source)
}

/**
 * Cordis-shaped callable over a kernel logger.
 * Child contexts return this same object; traceable access supplies the caller.
 */
export const createLogger = (ctx: Context, kernel: KernelLogger.Logger): Logger => {
  const invoke = function(this: LoggerHost, name?: string): NamedLogger {
    const config = resolveIntercept(this)
    const site = this[symbols.caller] ?? this.ctx
    const resolved = name ?? config.name ?? hyphenate(site.fiber.name)
    return new LogView({
      name: resolved,
      ...(config.level !== undefined ? { level: config.level } : {}),
      meta: { fiber: new WeakRef(site.fiber) }
    }, kernel)
  }

  const self = function(this: unknown, ...args: Array<unknown>) {
    const receiver = this != null && (typeof this === "object" || typeof this === "function")
        && (this as { readonly [symbols.tracker]?: unknown })[symbols.tracker] !== undefined
      ? this
      : self
    return invoke.apply(receiver as LoggerHost, args as [string?])
  } as Logger & LoggerHost

  Object.defineProperty(self, "name", { value: "logger", configurable: true })
  Object.defineProperty(self, symbols.tracker, {
    value: { property: "ctx", noShadow: true },
    configurable: true
  })
  Object.defineProperty(self, symbols.invoke, { value: invoke, configurable: true })
  Object.defineProperty(self, "buffer", {
    get: () => kernel.buffer,
    enumerable: true
  })
  Object.defineProperty(self, "bufferSize", {
    get: () => kernel.bufferSize,
    set: (value: number) => {
      kernel.bufferSize = value
    },
    enumerable: true
  })
  Object.defineProperty(self, "exporters", {
    get: () => kernel.exporters,
    enumerable: true
  })
  Object.defineProperty(self, "ctx", { value: ctx, writable: true, configurable: true })

  const log = (type: LoggerType) =>
    function(this: LoggerHost, ...args: Array<unknown>) {
      return invoke.call(this)[type](...args)
    }
  self.error = log("error")
  self.info = log("info")
  self.warn = log("warn")
  self.debug = log("debug")

  Object.defineProperty(self, "exporter", {
    writable: true,
    configurable: true,
    value(this: LoggerHost, exporter: Exporter) {
      return this.ctx.effect(() => {
        const remove = Effect.runSync(kernel.addExporter({
          ...(exporter.levels !== undefined ? { levels: exporter.levels } : {}),
          export: exporter.export
        }))
        return remove
      })
    }
  })

  return self
}
