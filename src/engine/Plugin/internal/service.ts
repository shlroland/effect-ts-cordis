import { type Context, type Effect, Schema } from "effect"
import { type Pipeable, Prototype as PipeablePrototype } from "effect/Pipeable"

export const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

const DependenciesBrand: unique symbol = Symbol.for("effect-ts-cordis/Dependencies")

export type PluginService<Shape> = Context.Service<Shape, Shape> & {
  readonly [PluginServiceBrand]: true
  /** Display / Effect Context key. Identity for dedup is the tag reference itself. */
  readonly pluginKey: string
}

type NamedTags = Readonly<Record<string, PluginService<any>>>

export type Dependencies<Tags extends NamedTags = Record<never, never>> = Readonly<Tags> & Pipeable & {
  readonly [DependenciesBrand]: true
}

export const dependencies = <const Tags extends NamedTags>(
  tags: Tags & { readonly pipe?: never }
): Dependencies<Tags> => {
  if (Object.hasOwn(tags, "pipe")) {
    throw new InvalidRequirement({ description: "Plugin dependency names reserve \"pipe\" for composition." })
  }
  const grouped: Dependencies<Tags> = { ...tags, pipe: PipeablePrototype.pipe, [DependenciesBrand]: true }
  Object.defineProperty(grouped, "pipe", { enumerable: false })
  return Object.freeze(grouped)
}

export const isDependencies = (input: RequiresInput): input is Dependencies => DependenciesBrand in input

export type RequiresInput = PluginService<any> | ReadonlyArray<PluginService<any>> | Dependencies

/**
 * Effect `R` identifiers covered by an explicit `requires` list.
 * Cover: `[Effect.Services<Eff>] extends [IdentifiersOf<Requires>]` (`R ⊆ Ids`).
 * Empty `requires` → `never` (not `unknown` — bare `[number]` on `[]` is unsafe).
 */
export type IdentifiersOf<Req extends ReadonlyArray<Context.Key<any, any>>> = [Req[number]] extends [never] ? never
  : Req[number] extends Context.Key<infer I, any> ? I
  : never

/** Identifiers from an input to `Plugin.requires`. */
export type IdentifiersOfInput<T> = T extends ReadonlyArray<Context.Key<any, any>> ? IdentifiersOf<T>
  : T extends Context.Key<infer I, any> ? I
  : T extends Dependencies<infer Tags> ? Context.Service.Identifier<Tags[Extract<keyof Tags, string | number>]>
  : never

/** Compile-time signal when body `R` is not covered by `requires`. */
export type CoverMismatch<Listed, R> = {
  readonly _tag: "CoverMismatch"
  /** Services the body needs */
  readonly R: R
  /** Identifiers listed in `requires` */
  readonly listed: Listed
}

/**
 * Generator factory accepted by immediate `gen(requires, fn)` / `effect(tag, requires, fn)`
 * only when `R ⊆ IdentifiersOf<Requires>`.
 */
export type CoverFn<
  Requires extends ReadonlyArray<Context.Key<any, any>>,
  Eff extends Effect.Effect<any, any, any>,
  AEff
> = [Effect.Services<Eff>] extends [IdentifiersOf<Requires>] ? () => Generator<Eff, AEff, never>
  : CoverMismatch<IdentifiersOf<Requires>, Effect.Services<Eff>>

export const isPluginService = <Shape>(service: unknown): service is PluginService<Shape> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

/** A `requires` entry was not a Plugin.service tag, or target graph is invalid. */
export class InvalidRequirement extends Schema.TaggedError<InvalidRequirement>()("InvalidRequirement", {
  description: Schema.String
}) {}

export const normalizeRequires = (
  requires: ReadonlyArray<PluginService<any>>,
  exclude?: ReadonlyArray<PluginService<any>>
): Array<PluginService<any>> => {
  const excluded = exclude === undefined ? undefined : new Set(exclude)
  const out: Array<PluginService<any>> = []
  const seen = new Set<PluginService<any>>()
  for (const tag of requires) {
    if (!isPluginService(tag)) {
      throw new InvalidRequirement({
        description: `Plugin requires entries must be Plugin.service tags. Got: ${String(tag)}`
      })
    }
    if (excluded !== undefined && excluded.has(tag)) {
      continue
    }
    if (seen.has(tag)) {
      continue
    }
    seen.add(tag)
    out.push(tag)
  }
  return out
}

export const tagsFromInput = (
  input: RequiresInput
): ReadonlyArray<PluginService<any>> => {
  if (isPluginService(input)) return [input]
  if (isDependencies(input)) return Object.values(input)
  return input
}
