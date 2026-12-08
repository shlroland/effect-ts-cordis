import { Predicate, Schema } from "effect"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { messageOf } from "./internal/error.ts"

/**
 * A `!!js` scalar from a patch file. The YAML parser keeps the source text. It runs only when the loader resolves an
 * entry, so the raw form stays available for writing a patch back.
 */
export const JsExprSchema = Schema.Struct({ __jsExpr: Schema.String })

export type JsExpr = typeof JsExprSchema.Type

export const isJsExpr = (value: unknown): value is JsExpr =>
  Predicate.isObject(value) && Object.hasOwn(value, "__jsExpr") && Predicate.isString(value.__jsExpr)

export const hasJsExpr = (value: unknown): boolean =>
  isJsExpr(value) || (Predicate.isObject(value) && Object.values(value).some(hasJsExpr))

/** What a profile reports about itself. Expressions read it as `ctx.get("profileContext")`. */
export interface ProfileContext {
  readonly name: string
  readonly dir: string
}

export interface ScopeOptions {
  readonly profileContext?: ProfileContext | undefined
  readonly baseUrl?: string | undefined
  /** Overrides `$DSH_HOME`, then `~/.dsh`, as the base of `dshHomePath`. */
  readonly dshHome?: string | undefined
}

export const resolveDshHome = (configured?: string) => {
  const fromEnv = process.env.DSH_HOME
  const selected = configured ??
    (Predicate.isNotUndefined(fromEnv) && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), ".dsh"))
  return resolve(selected)
}

/**
 * Names an expression can read besides globals such as `process`. The loader exposes the few names the DSH patches use.
 * Anything else is a ReferenceError, so a new dependency on the loader shows up as a failing entry.
 */
export const makeScope = (options: ScopeOptions = {}) => {
  const home = resolveDshHome(options.dshHome)
  const services = new Map<string, unknown>()
  if (Predicate.isNotUndefined(options.profileContext)) {
    services.set("profileContext", options.profileContext)
  }
  return {
    ctx: { get: (name: string) => services.get(name) },
    baseUrl: options.baseUrl,
    dshHomePath: (...segments: Array<string>) => join(home, ...segments)
  }
}

export type ExpressionScope = ReturnType<typeof makeScope>

// Profile files are trusted code, like the plugins they select. This is a calculator for config values, not a sandbox.
const run = new Function("scope", "expr", "with (scope) { return eval(expr) }") as (
  scope: ExpressionScope,
  expr: string
) => unknown

export class ExpressionError extends Schema.TaggedError<ExpressionError>()("ExpressionError", {
  id: Schema.String,
  field: Schema.Literals(["disabled", "config"]),
  message: Schema.String
}) {}

export const evaluate = (scope: ExpressionScope, expression: string): unknown => {
  try {
    return run(scope, expression)
  } catch (cause) {
    throw new Error(`!!js ${expression} threw ${messageOf(cause)}`, { cause })
  }
}

/** Copies `value` with every `!!js` node replaced by its result. */
export const interpolate = (scope: ExpressionScope, value: unknown): unknown => {
  if (isJsExpr(value)) {
    return evaluate(scope, value.__jsExpr)
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolate(scope, item))
  }
  if (Predicate.isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(scope, item)]))
  }
  return value
}
