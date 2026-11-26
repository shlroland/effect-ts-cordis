import { Context, Deferred, Effect, Layer, Option, PubSub, Schema, Stream } from "effect"
import type * as InstanceId from "../../Instance/internal/id.ts"
import type { InstanceStatus } from "../../Instance/internal/lifecycle.ts"
import * as Realm from "./realm.ts"

export { DefaultRealm, type RealmLabel, resolveRealm } from "./realm.ts"

export class ServiceNotFound extends Schema.TaggedError<ServiceNotFound>()("ServiceNotFound", {
  /** Context / Plugin service key string (`tag.key`). */
  key: Schema.String
}) {}

/** Cordis-aligned: same isolate/realm slot may only have one live provider. */
export class ServiceAlreadyRegistered
  extends Schema.TaggedError<ServiceAlreadyRegistered>()("ServiceAlreadyRegistered", {
    key: Schema.String,
    /** Providing Instance name when known (Cordis: fiber.name). */
    ownerName: Schema.optionalKey(Schema.String)
  })
{}

export interface Dependent {
  readonly id: InstanceId.InstanceId
  readonly unloaded: Deferred.Deferred<void>
}

/**
 * Optional provide-time owner (Cordis `Impl.ctx.fiber`).
 * Used for duplicate-provide errors and strict {@link Registry.get}.
 */
export interface ServiceOwner {
  /** Providing Instance id — used for Cordis L-Unload wait before effect dispose. */
  readonly id: InstanceId.InstanceId
  readonly name: string
  readonly isolated?: boolean
  readonly check?: () => boolean
  readonly status: Effect.Effect<InstanceStatus>
}

export interface Binding<S> {
  readonly value: S
  readonly generation: number
  readonly owner: ServiceOwner | undefined
}

interface Slot extends Binding<unknown> {
  value: unknown
  retiring: boolean
  readonly dependents: Map<InstanceId.InstanceId, Deferred.Deferred<void>>
}

export class ServiceOwnerMismatch extends Schema.TaggedError<ServiceOwnerMismatch>()("ServiceOwnerMismatch", {
  key: Schema.String
}) {}

/**
 * Realm-keyed service table.
 * Slot = (`realm`, `tag.key`); omitted realm resolves to {@link DefaultRealm}.
 * `changes` bumps a revision on provide/unregister for Instance supervisors.
 *
 * Same dual as `Effect.Effect` / `Scope.Scope` / `Clock.Clock`:
 * - type: `Registry.Registry`
 * - tag:  `Registry.Registry` (yield / provide)
 * - ctor: `Registry.make`
 * - layer: `Registry.layer`
 */
export interface Registry {
  /**
   * Register `value` at (`realm`, `tag.key`).
   * Fails with {@link ServiceAlreadyRegistered} if the slot is occupied by another owner.
   * Same owner → in-place replace (returns the new binding generation).
   * Cross-owner replace = `unregister` then `provide`.
   */
  readonly provide: <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel,
    owner?: ServiceOwner
  ) => Effect.Effect<number, ServiceAlreadyRegistered>
  /**
   * Cordis `provide` withdraw: generation from {@link provide}'s return value.
   * Superseded generations only await dependents snapshotted at replace time.
   */
  readonly withdrawAtGeneration: <I, S>(
    tag: Context.Key<I, S>,
    realm: Realm.RealmLabel | undefined,
    generation: number
  ) => Effect.Effect<void>
  /**
   * Read a service.
   * `strict: true` (Cordis default for reflect.get) → missing when owner exists but is not Active.
   */
  readonly get: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel,
    options?: { readonly strict?: boolean }
  ) => Effect.Effect<S, ServiceNotFound>
  readonly unregister: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  readonly changes: Stream.Stream<number>
  /** Defaults to {@link DefaultRealm} until isolate wiring passes realm through. */
  readonly isTearingDown: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<boolean>
  readonly registerDependent: (
    tag: Context.Key<any, any>,
    dependent: Dependent,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  readonly unregisterDependent: (
    tag: Context.Key<any, any>,
    id: InstanceId.InstanceId,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  /** Owner recorded at provide time, if any. */
  readonly ownerOf: (
    tag: Context.Key<any, any>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<Option.Option<ServiceOwner>>
  readonly lookupBinding: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<Option.Option<Binding<S>>>
  readonly set: <I, S>(
    tag: Context.Key<I, S>,
    realm: Realm.RealmLabel,
    ownerId: InstanceId.InstanceId,
    value: S
  ) => Effect.Effect<void, ServiceNotFound | ServiceOwnerMismatch>
  readonly bindingForDependent: <I, S>(
    tag: Context.Key<I, S>,
    realm: Realm.RealmLabel,
    id: InstanceId.InstanceId
  ) => Effect.Effect<Option.Option<Binding<S>>>
  /**
   * Bump `changes` without mutating slots (Cordis: fiber → Active notifies inject waiters
   * that strict gets may now succeed).
   */
  readonly notify: () => Effect.Effect<void>
  /**
   * Cordis `_unload` preamble: mark owned slots tearing-down, bump revision (wake
   * dependents), then await every dependent's `unloaded` — **before** the owner's
   * effect disposers run.
   */
  readonly awaitOwnerDependents: (
    ownerId: InstanceId.InstanceId
  ) => Effect.Effect<void>
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const Registry: Context.Service<Registry, Registry> = Context.Service(
  "effect-ts-cordis/Registry"
)

export const make: Effect.Effect<Registry> = Effect.gen(function*() {
  const revisions = yield* PubSub.unbounded<number>({ replay: 1 })
  let revision = 0
  yield* PubSub.publish(revisions, revision)
  // A notification can wake a plugin that synchronously registers another service.
  const notify = () =>
    Effect.sync(() => {
      revision += 1
      PubSub.publishUnsafe(revisions, revision)
    })
  const realms = new Map<Realm.RealmLabel, Map<string, Slot>>()
  const retired = new Map<number, { readonly realm: Realm.RealmLabel; readonly key: string; readonly slot: Slot }>()
  let generation = 0

  const current = (realm: Realm.RealmLabel, key: string) => realms.get(realm)?.get(key)
  const binding = <S>(slot: Slot | undefined): Option.Option<Binding<S>> =>
    slot === undefined ? Option.none() : Option.some({
      value: slot.value as S,
      generation: slot.generation,
      owner: slot.owner
    })

  const provide: Registry["provide"] = (tag, value, label, owner) =>
    Effect.gen(function*() {
      const realm = Realm.resolveRealm(label)
      const id = yield* Effect.suspend(() => {
        let slots = realms.get(realm)
        const previous = slots?.get(tag.key)
        if (previous !== undefined) {
          if (owner === undefined || previous.owner?.id !== owner.id || value === undefined) {
            return Effect.fail(
              new ServiceAlreadyRegistered({
                key: tag.key,
                ...(previous.owner === undefined ? {} : { ownerName: previous.owner.name })
              })
            )
          }
          if (previous.dependents.size > 0) {
            retired.set(previous.generation, { realm, key: tag.key, slot: previous })
          }
        }
        if (slots === undefined) {
          slots = new Map()
          realms.set(realm, slots)
        }
        const id = ++generation
        slots.set(tag.key, { value, generation: id, owner, retiring: false, dependents: new Map() })
        return Effect.succeed(id)
      })
      yield* notify()
      return id
    }).pipe(Effect.uninterruptible)

  const lookupBinding: Registry["lookupBinding"] = <I, S>(tag: Context.Key<I, S>, label?: Realm.RealmLabel) =>
    Effect.sync(() => binding<S>(current(Realm.resolveRealm(label), tag.key)))

  const get: Registry["get"] = (tag, label, options) =>
    Effect.gen(function*() {
      const found = yield* lookupBinding(tag, label)
      if (Option.isNone(found)) {
        return yield* new ServiceNotFound({ key: tag.key })
      }
      const { owner, value } = found.value
      if (options?.strict === true && owner !== undefined) {
        const status = yield* owner.status
        if (status === "Loading" || status === "Pending" || status === "Failed") {
          return yield* new ServiceNotFound({ key: tag.key })
        }
        if (owner.check !== undefined) {
          const available = yield* Effect.try({
            try: owner.check,
            catch: () => new ServiceNotFound({ key: tag.key })
          })
          if (!available) return yield* new ServiceNotFound({ key: tag.key })
        }
      }
      return value
    })

  const set: Registry["set"] = (tag, realm, ownerId, value) =>
    Effect.suspend((): Effect.Effect<void, ServiceNotFound | ServiceOwnerMismatch> => {
      const slot = current(realm, tag.key)
      if (slot === undefined) {
        return Effect.fail(new ServiceNotFound({ key: tag.key }))
      }
      if (slot.owner?.id !== ownerId) {
        return Effect.fail(new ServiceOwnerMismatch({ key: tag.key }))
      }
      slot.value = value
      return Effect.void
    })

  function awaitDependents(slots: ReadonlyArray<Slot>) {
    const waiting = slots.flatMap((slot) => [...slot.dependents.values()])
    return Effect.forEach(waiting, Deferred.await, { concurrency: "unbounded", discard: true })
  }

  function withdraw(realm: Realm.RealmLabel, key: string, id?: number): Effect.Effect<void> {
    return Effect.gen(function*() {
      const slot = yield* Effect.sync(() => {
        const live = current(realm, key)
        if (live !== undefined && (id === undefined || live.generation === id)) {
          live.retiring = true
          return live
        }
        const old = id === undefined ? undefined : retired.get(id)
        return old?.realm === realm && old.key === key ? old.slot : undefined
      })
      if (slot === undefined) return
      yield* notify()
      yield* awaitDependents([slot])
      yield* Effect.sync(() => {
        retired.delete(slot.generation)
        const slots = realms.get(realm)
        if (slots?.get(key) === slot) {
          slots.delete(key)
          if (slots.size === 0) realms.delete(realm)
        }
      })
      yield* notify()
    }).pipe(Effect.uninterruptible)
  }

  return {
    provide,
    lookupBinding,
    get,
    set,
    withdrawAtGeneration: (tag, label, id) => withdraw(Realm.resolveRealm(label), tag.key, id),
    unregister: (tag, label) => withdraw(Realm.resolveRealm(label), tag.key),
    changes: Stream.fromPubSub(revisions),
    isTearingDown: (tag, label) => Effect.sync(() => current(Realm.resolveRealm(label), tag.key)?.retiring === true),
    registerDependent: (tag, dependent, label) =>
      Effect.sync(() => {
        const slot = current(Realm.resolveRealm(label), tag.key)
        if (slot !== undefined && !slot.retiring) slot.dependents.set(dependent.id, dependent.unloaded)
      }),
    unregisterDependent: (tag, id, label) =>
      Effect.sync(() => {
        const realm = Realm.resolveRealm(label)
        current(realm, tag.key)?.dependents.delete(id)
        for (const [generation, entry] of retired) {
          if (entry.realm === realm && entry.key === tag.key) {
            entry.slot.dependents.delete(id)
            if (entry.slot.dependents.size === 0) retired.delete(generation)
          }
        }
      }),
    ownerOf: (tag, label) =>
      Effect.sync(() => Option.fromUndefinedOr(current(Realm.resolveRealm(label), tag.key)?.owner)),
    bindingForDependent: <I, S>(tag: Context.Key<I, S>, realm: Realm.RealmLabel, id: InstanceId.InstanceId) =>
      Effect.sync(() => {
        const slot = current(realm, tag.key)
        if (slot?.dependents.has(id)) return binding<S>(slot)
        for (const entry of retired.values()) {
          if (entry.realm === realm && entry.key === tag.key && entry.slot.dependents.has(id)) {
            return binding<S>(entry.slot)
          }
        }
        return Option.none()
      }),
    notify,
    awaitOwnerDependents: (ownerId) =>
      Effect.gen(function*() {
        const slots = yield* Effect.sync(() => {
          const slots: Array<Slot> = []
          for (const byKey of realms.values()) {
            for (const slot of byKey.values()) {
              if (slot.owner?.id === ownerId) {
                slot.retiring = true
                slots.push(slot)
              }
            }
          }
          for (const { slot } of retired.values()) {
            if (slot.owner?.id === ownerId) slots.push(slot)
          }
          return slots
        })
        if (slots.length > 0) {
          yield* notify()
          yield* awaitDependents(slots)
        }
      })
  } satisfies Registry
})

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
