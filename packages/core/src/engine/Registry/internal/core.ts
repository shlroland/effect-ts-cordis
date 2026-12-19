import { Context, Deferred, Effect, Layer, Match, Option, Predicate, Schema, type Scope, type Stream } from "effect"
import { CurrentCleanup } from "../../Instance/internal/current.ts"
import type * as InstanceId from "../../Instance/internal/id.ts"
import type { InstanceStatus } from "../../Instance/internal/lifecycle.ts"
import * as Changes from "./Changes.ts"
import { CheckReceiver } from "./CheckReceiver.ts"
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

export class ServiceOwnerDraining extends Schema.TaggedError<ServiceOwnerDraining>()("ServiceOwnerDraining", {
  key: Schema.String,
  ownerName: Schema.String
}) {}

export class ServiceOwnerMismatch extends Schema.TaggedError<ServiceOwnerMismatch>()("ServiceOwnerMismatch", {
  key: Schema.String
}) {}

export interface Dependent {
  readonly id: InstanceId.InstanceId
  readonly unloaded: Deferred.Deferred<void>
}

export interface DependentTicket {
  readonly tag: Context.Key<unknown, unknown>
  readonly realm: Realm.RealmLabel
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
  /** The owning Instance scope, when teardown must wait for dependent loads. */
  readonly scope?: Scope.Scope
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
  readonly token: symbol
  value: unknown
  realm: Realm.RealmLabel
  retiring: boolean
  readonly dependents: Map<
    InstanceId.InstanceId,
    Map<Deferred.Deferred<void>, Realm.RealmLabel>
  >
}

/**
 * Realm-keyed service table.
 * Slot = (`realm`, `tag.key`); omitted realm resolves to {@link DefaultRealm}.
 * `changes` wakes Instance supervisors on publication, withdrawal, owner drain, realm migration, and explicit notification.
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
   * Fails with {@link ServiceOwnerDraining} throughout owner teardown, including cleanup.
   * A draining owner fails with {@link ServiceOwnerDraining}, including when publishing a new key.
   * Same owner → replace the binding and return its new generation.
   * Cross-owner replace = `unregister` then `provide`.
   */
  readonly provide: <S>(
    tag: Context.Key<unknown, S>,
    value: S,
    realm?: Realm.RealmLabel,
    owner?: ServiceOwner
  ) => Effect.Effect<number, ServiceAlreadyRegistered | ServiceOwnerDraining>
  /**
   * Cordis `provide` withdraw: generation from {@link provide}'s return value.
   * Superseded generations only await dependents snapshotted at replace time.
   */
  readonly withdrawAtGeneration: <S>(
    tag: Context.Key<unknown, S>,
    realm: Realm.RealmLabel | undefined,
    generation: number
  ) => Effect.Effect<void>
  /**
   * Read a service.
   * Strict reads hide Pending, Loading, and Failed owners and apply the consumer readiness check.
   * During unload a binding stays readable for cleanup. Admission also checks whether the slot is retiring.
   * Passing a generation restricts the read to that exact binding.
   */
  readonly get: <S>(
    tag: Context.Key<unknown, S>,
    realm?: Realm.RealmLabel,
    options?: { readonly strict?: boolean; readonly generation?: number }
  ) => Effect.Effect<S, ServiceNotFound>
  readonly unregister: <S>(
    tag: Context.Key<unknown, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  readonly changes: Stream.Stream<number>
  /** The latest revision published to changes, readable during a synchronous activation commit. */
  readonly currentRevision?: () => number
  /** Defaults to {@link DefaultRealm} until isolate wiring passes realm through. */
  readonly isTearingDown: <S>(
    tag: Context.Key<unknown, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<boolean>
  readonly registerDependent: (
    tag: Context.Key<any, any>,
    dependent: Dependent,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  readonly unregisterDependent: (
    ticket: DependentTicket,
    child: Pick<Dependent, "id">
  ) => Effect.Effect<void>
  /** Owner recorded at provide time, if any. */
  readonly ownerOf: (
    tag: Context.Key<any, any>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<Option.Option<ServiceOwner>>
  readonly lookupBinding: <S>(
    tag: Context.Key<unknown, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<Option.Option<Binding<S>>>
  /** Current location of an installed generation, including during its unload drain. */
  readonly realmOfGeneration?: (tag: Context.Key<any, any>, generation: number) => Realm.RealmLabel | undefined
  /** Checks the binding's generation and retirement flag in the given realm. */
  readonly isCurrentGeneration?: (
    tag: Context.Key<any, any>,
    realm: Realm.RealmLabel,
    generation: number
  ) => boolean
  /** Check a shared declaration against all installed bindings without exposing their values. */
  readonly hasBindingInAnyRealm?: (tag: Context.Key<any, any>) => boolean
  /** Current service names and stable reflection keys, without exposing service values. */
  readonly bindingKeys?: () => Iterable<{ key: string; realm: Realm.RealmLabel; token: symbol }>
  readonly bindingInRealm: (realm: Realm.RealmLabel) => Effect.Effect<Option.Option<Binding<unknown> & { key: string }>>
  readonly moveBinding: (
    key: string,
    from: Realm.RealmLabel,
    to: Realm.RealmLabel,
    generation: number
  ) => Effect.Effect<void>
  readonly set: <S>(
    tag: Context.Key<unknown, S>,
    realm: Realm.RealmLabel,
    ownerId: InstanceId.InstanceId,
    value: S
  ) => Effect.Effect<void, ServiceNotFound | ServiceOwnerMismatch>
  readonly bindingForDependent: <S>(
    tag: Context.Key<unknown, S>,
    realm: Realm.RealmLabel,
    id: InstanceId.InstanceId
  ) => Effect.Effect<Option.Option<Binding<S>>>
  /**
   * Bump `changes` without mutating slots (Cordis: fiber → Active notifies inject waiters
   * that strict gets may now succeed).
   */
  readonly notify: (select?: Changes.SelectConsumer | InstanceId.InstanceId) => Effect.Effect<void>
  readonly watch?: Changes.Changes["watch"]
  /**
   * Cordis `_unload` preamble: mark owned slots tearing-down, bump revision (wake
   * dependents), then await every dependent's `unloaded` — **before** the owner's
   * effect disposers run.
   */
  readonly awaitOwnerDependents: (
    ownerId: InstanceId.InstanceId
  ) => Effect.Effect<void>
  /** Drain existing dependents and keep the owner closed to publication throughout cleanup. */
  readonly withOwnerDrain: <A, E, R>(
    ownerId: InstanceId.InstanceId,
    cleanup: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R>
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const Registry: Context.Service<Registry, Registry> = Context.Service(
  "effect-ts-cordis/Registry"
)

const makeRegistry: Effect.Effect<Registry, never, Changes.Changes> = Effect.gen(function*() {
  const changes = yield* Changes.Changes
  const notify = changes.notify
  const realms = new Map<Realm.RealmLabel, Map<string, Slot>>()
  const slotsByGeneration = new Map<number, { readonly key: string; readonly slot: Slot }>()
  const ownerDrains = new Map<InstanceId.InstanceId, number>()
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
      const id = yield* Effect.suspend((): Effect.Effect<number, ServiceAlreadyRegistered | ServiceOwnerDraining> => {
        if (owner !== undefined && ownerDrains.has(owner.id)) {
          return Effect.fail(new ServiceOwnerDraining({ key: tag.key, ownerName: owner.name }))
        }
        let slots = realms.get(realm)
        const previous = slots?.get(tag.key)
        if (Predicate.isNotNullish(previous)) {
          if (
            Predicate.isNullish(owner) ||
            previous.owner?.id !== owner?.id ||
            Predicate.isNullish(value)
          ) {
            return Effect.fail(
              new ServiceAlreadyRegistered({
                key: tag.key,
                ...(Predicate.isNullish(previous.owner) ? {} : { ownerName: previous.owner.name })
              })
            )
          }
          if (previous.dependents.size === 0) slotsByGeneration.delete(previous.generation)
        }
        if (Predicate.isNullish(slots)) {
          slots = new Map()
          realms.set(realm, slots)
        }
        const id = ++generation
        const slot = {
          token: Symbol(tag.key),
          value,
          generation: id,
          owner,
          realm,
          retiring: false,
          dependents: new Map()
        }
        slots.set(tag.key, slot)
        slotsByGeneration.set(id, { key: tag.key, slot })
        return Effect.succeed(id)
      })
      yield* notify()
      return id
    }).pipe(Effect.uninterruptible)

  const lookupBinding: Registry["lookupBinding"] = <S>(tag: Context.Key<unknown, S>, label?: Realm.RealmLabel) =>
    Effect.sync(() => binding<S>(current(Realm.resolveRealm(label), tag.key)))

  const get: Registry["get"] = (tag, label, options) =>
    Effect.gen(function*() {
      const found = yield* lookupBinding(tag, label)
      if (
        Option.isNone(found) || (options?.generation !== undefined && found.value.generation !== options.generation)
      ) {
        return yield* new ServiceNotFound({ key: tag.key })
      }
      const { owner, generation } = found.value
      let { value } = found.value

      if (options?.strict === true && Predicate.isNotNullish(owner)) {
        const status = yield* owner.status

        yield* Match.value(status).pipe(
          Match.whenOr("Loading", "Pending", "Failed", () => Effect.fail(new ServiceNotFound({ key: tag.key }))),
          Match.orElse(() => Effect.void)
        )

        // set() retains the generation. Check the value installed after the status wait.
        const installed = yield* lookupBinding(tag, label)
        if (Option.isNone(installed) || installed.value.generation !== generation) {
          return yield* new ServiceNotFound({ key: tag.key })
        }
        value = installed.value.value
        if (Predicate.isNotNullish(owner.check)) {
          const check = owner.check
          const receiver = yield* CheckReceiver
          const available = yield* Effect.try({
            try: () => check.call(receiver(value)),
            catch: () => new ServiceNotFound({ key: tag.key })
          })
          if (!available) return yield* new ServiceNotFound({ key: tag.key })
        }
        const latest = current(Realm.resolveRealm(label), tag.key)
        if (latest?.generation !== generation || !Object.is(latest.value, value)) {
          return yield* new ServiceNotFound({ key: tag.key })
        }
      }
      return value
    })

  const set: Registry["set"] = (tag, realm, ownerId, value) =>
    Effect.suspend((): Effect.Effect<void, ServiceNotFound | ServiceOwnerMismatch> => {
      const slot = current(realm, tag.key)
      if (Predicate.isNullish(slot)) {
        return Effect.fail(new ServiceNotFound({ key: tag.key }))
      }
      if (slot.owner?.id !== ownerId) {
        return Effect.fail(new ServiceOwnerMismatch({ key: tag.key }))
      }
      slot.value = value
      return Effect.void
    })

  function awaitDependents(slots: ReadonlyArray<Slot>) {
    const waiting = slots.flatMap((slot) => [...slot.dependents.values()].flatMap((tickets) => [...tickets.keys()]))
    return Effect.forEach(waiting, Deferred.await, { concurrency: "unbounded", discard: true })
  }

  function withdraw(realm: Realm.RealmLabel, key: string, id?: number): Effect.Effect<void> {
    return Effect.gen(function*() {
      const slot = yield* Effect.sync(() => {
        const entry = id === undefined ? undefined : slotsByGeneration.get(id)
        const slot = id === undefined ? current(realm, key) : entry?.key === key ? entry.slot : undefined
        if (slot !== undefined) slot.retiring = true
        return slot
      })
      if (slot === undefined) return
      yield* notify()
      const finish = Effect.gen(function*() {
        yield* awaitDependents([slot])
        slotsByGeneration.delete(slot.generation)
        const slots = realms.get(slot.realm)
        if (slots?.get(key) === slot) {
          slots.delete(key)
          if (slots.size === 0) realms.delete(slot.realm)
        }
        yield* notify()
      })
      const caller = yield* CurrentCleanup
      if (caller?.dependsOn(changes.changes, slot.generation)) {
        yield* Effect.forkDetach(finish, { startImmediately: true, uninterruptible: true })
      } else {
        yield* finish
      }
    }).pipe(Effect.uninterruptible)
  }

  const withOwnerDrain: Registry["withOwnerDrain"] = (ownerId, cleanup) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        ownerDrains.set(ownerId, (ownerDrains.get(ownerId) ?? 0) + 1)
        const slots: Array<Slot> = []
        for (const { slot } of slotsByGeneration.values()) {
          if (slot.owner?.id === ownerId) {
            slot.retiring = true
            slots.push(slot)
          }
        }
        return slots
      }),
      (slots) =>
        Effect.gen(function*() {
          if (slots.length > 0) {
            yield* notify()
            yield* awaitDependents(slots)
          }
          return yield* cleanup
        }),
      () =>
        Effect.sync(() => {
          const remaining = ownerDrains.get(ownerId)! - 1
          if (remaining === 0) ownerDrains.delete(ownerId)
          else ownerDrains.set(ownerId, remaining)
        })
    )

  return {
    provide,
    lookupBinding,
    realmOfGeneration: (tag, generation) => {
      const entry = slotsByGeneration.get(generation)
      if (entry?.key !== tag.key || current(entry.slot.realm, tag.key) !== entry.slot) return undefined
      return entry.slot.realm
    },
    isCurrentGeneration: (tag, realm, generation) => {
      const slot = current(realm, tag.key)
      return slot?.generation === generation && !slot.retiring
    },
    hasBindingInAnyRealm: (tag) => {
      for (const slots of realms.values()) {
        if (slots.has(tag.key)) return true
      }
      return false
    },
    *bindingKeys() {
      for (const [realm, slots] of realms) {
        for (const [key, slot] of slots) {
          const token = typeof realm === "symbol" && slots.size === 1 ? realm : slot.token
          yield { key, realm, token }
        }
      }
    },
    bindingInRealm: (realm) =>
      Effect.sync(() => {
        const entries = realms.get(realm)
        if (entries?.size !== 1) return Option.none()
        for (const [key, slot] of entries) {
          return Option.some({ key, value: slot.value, generation: slot.generation, owner: slot.owner })
        }
        return Option.none()
      }),
    moveBinding: (key, from, to, generation) =>
      Effect.suspend(() => {
        const slot = current(from, key)
        if (
          from === to || slot?.generation !== generation || slot.retiring || current(to, key) !== undefined
        ) return Effect.void
        const source = realms.get(from)
        source?.delete(key)
        if (source?.size === 0) realms.delete(from)
        let target = realms.get(to)
        if (target === undefined) {
          target = new Map()
          realms.set(to, target)
        }
        slot.realm = to
        target.set(key, slot)
        return notify()
      }).pipe(Effect.uninterruptible),
    get,
    set,
    withdrawAtGeneration: (tag, label, id) => withdraw(Realm.resolveRealm(label), tag.key, id),
    unregister: (tag, label) => withdraw(Realm.resolveRealm(label), tag.key),
    changes: changes.changes,
    watch: changes.watch,
    currentRevision: changes.currentRevision,
    isTearingDown: (tag, label) => Effect.sync(() => current(Realm.resolveRealm(label), tag.key)?.retiring === true),
    registerDependent: (tag, dependent, label) =>
      Effect.sync(() => {
        const slot = current(Realm.resolveRealm(label), tag.key)
        if (slot !== undefined && !slot.retiring) {
          const tickets = slot.dependents.get(dependent.id)
          if (tickets === undefined) slot.dependents.set(dependent.id, new Map([[dependent.unloaded, slot.realm]]))
          else tickets.set(dependent.unloaded, slot.realm)
        }
      }),
    unregisterDependent: (ticket, child) =>
      Effect.sync(() => {
        for (const [generation, entry] of slotsByGeneration) {
          if (entry.key !== ticket.tag.key) continue
          const { slot } = entry
          const tickets = slot.dependents.get(child.id)
          if (tickets?.get(ticket.unloaded) !== ticket.realm) continue
          tickets.delete(ticket.unloaded)
          if (tickets.size === 0) slot.dependents.delete(child.id)
          if (slot.dependents.size === 0 && current(slot.realm, entry.key) !== slot && !slot.retiring) {
            slotsByGeneration.delete(generation)
          }
        }
      }),
    ownerOf: (tag, label) =>
      Effect.sync(() => Option.fromUndefinedOr(current(Realm.resolveRealm(label), tag.key)?.owner)),
    bindingForDependent: <S>(tag: Context.Key<unknown, S>, realm: Realm.RealmLabel, id: InstanceId.InstanceId) =>
      Effect.sync(() => {
        const slot = current(realm, tag.key)
        if (slot?.dependents.has(id)) return binding<S>(slot)
        for (const entry of slotsByGeneration.values()) {
          const tickets = entry.slot.dependents.get(id)
          if (entry.key === tag.key && tickets !== undefined && [...tickets.values()].includes(realm)) {
            return binding<S>(entry.slot)
          }
        }
        return Option.none()
      }),
    notify: (select) =>
      typeof select === "number"
        ? notify((_consumer, name, realm) => current(realm, name)?.owner?.id === select)
        : notify(select),
    awaitOwnerDependents: (ownerId) => withOwnerDrain(ownerId, Effect.void),
    withOwnerDrain
  } satisfies Registry
})

export const make: Effect.Effect<Registry> = makeRegistry.pipe(Effect.provide(Changes.layer))

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, makeRegistry).pipe(Layer.provide(Changes.layer))
