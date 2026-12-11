import { type Context, type Effect, Schema } from "effect"
import { type Pipeable, Prototype as PipeablePrototype } from "effect/Pipeable"

export const PluginServiceBrand: unique symbol = Symbol.for("effect-ts-cordis/PluginService")

const DependenciesBrand: unique symbol = Symbol.for("effect-ts-cordis/Dependencies")
declare const PluginIdBrand: unique symbol

export type PluginId<Key extends string> = {
  readonly [PluginIdBrand]: (key: Key) => Key
}

export type PluginService<Key extends string, Shape> = Context.Service<PluginId<Key>, Shape> & {
  readonly [PluginServiceBrand]: true
  readonly pluginKey: Key
}

type NamedTags = Readonly<Record<string, PluginService<any, any>>>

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

export type RequiresInput = PluginService<any, any> | ReadonlyArray<PluginService<any, any>> | Dependencies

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

export const isPluginService = (service: unknown): service is PluginService<any, any> =>
  (typeof service === "object" || typeof service === "function")
  && service !== null
  && PluginServiceBrand in service

/** A `requires` entry was not a Plugin.service tag, or target graph is invalid. */
export class InvalidRequirement extends Schema.TaggedError<InvalidRequirement>()("InvalidRequirement", {
  description: Schema.String
}) {}

export const normalizeRequires = (
  requires: ReadonlyArray<PluginService<any, any>>,
  exclude?: ReadonlyArray<PluginService<any, any>>
): Array<PluginService<any, any>> => {
  const excluded = new Set(exclude?.map((tag) => tag.pluginKey))
  const out: Array<PluginService<any, any>> = []
  const seen = new Set<string>()
  for (const tag of requires) {
    if (!isPluginService(tag)) {
      throw new InvalidRequirement({
        description: `Plugin requires entries must be Plugin.service tags. Got: ${String(tag)}`
      })
    }
    if (excluded.has(tag.pluginKey)) {
      continue
    }
    if (seen.has(tag.pluginKey)) {
      continue
    }
    seen.add(tag.pluginKey)
    out.push(tag)
  }
  return out
}

export const tagsFromInput = (
  input: RequiresInput
): ReadonlyArray<PluginService<any, any>> => {
  if (isPluginService(input)) return [input]
  if (isDependencies(input)) return Object.values(input)
  return input
}
