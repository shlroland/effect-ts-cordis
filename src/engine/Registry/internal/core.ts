import { Context, Deferred, Effect, HashMap, HashSet, Layer, Option, Ref, Schema, type Stream } from "effect"
import type * as InstanceId from "../../Instance/internal/id.ts"
import type { InstanceStatus } from "../../Instance/internal/lifecycle.ts"
import * as Realm from "./realm.ts"
import * as Revision from "./revision.ts"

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
  readonly status: Effect.Effect<InstanceStatus>
}

interface SlotMeta {
  readonly owner: ServiceOwner | undefined
  /** Increments on same-owner in-place replace (Cordis provide×2). */
  readonly generation: number
}

/** Dependents snapshotted when a binding generation is replaced in place. */
type WithdrawSnapshots = HashMap.HashMap<
  Realm.RealmLabel,
  HashMap.HashMap<string, HashMap.HashMap<number, ReadonlyArray<Dependent>>>
>

type RealmStore = HashMap.HashMap<Realm.RealmLabel, Context.Context<any>>
type RealmTearingDown = HashMap.HashMap<Realm.RealmLabel, HashSet.HashSet<string>>
type RealmDependents = HashMap.HashMap<
  Realm.RealmLabel,
  HashMap.HashMap<string, ReadonlyArray<Dependent>>
>
type RealmMeta = HashMap.HashMap<Realm.RealmLabel, HashMap.HashMap<string, SlotMeta>>
type DrainingValues = HashMap.HashMap<Realm.RealmLabel, HashMap.HashMap<string, unknown>>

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
  /** Prior binding value while same-owner replace generations drain (Cordis in-place provide). */
  readonly drainingValueOf: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<Option.Option<S>>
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

const emptyContext = (): Context.Context<any> => Context.empty() as Context.Context<any>

export const make: Effect.Effect<Registry> = Effect.gen(function*() {
  const revision = yield* Revision.Revision

  const store = yield* Ref.make(HashMap.empty<Realm.RealmLabel, Context.Context<any>>())
  const metaRef = yield* Ref.make(
    HashMap.empty<Realm.RealmLabel, HashMap.HashMap<string, SlotMeta>>()
  )
  const tearingDownRef = yield* Ref.make(
    HashMap.empty<Realm.RealmLabel, HashSet.HashSet<string>>()
  )
  const dependentsRef = yield* Ref.make(
    HashMap.empty<Realm.RealmLabel, HashMap.HashMap<string, ReadonlyArray<Dependent>>>()
  )
  const withdrawSnapshotsRef = yield* Ref.make(
    HashMap.empty<
      Realm.RealmLabel,
      HashMap.HashMap<string, HashMap.HashMap<number, ReadonlyArray<Dependent>>>
    >()
  )
  const drainingValuesRef = yield* Ref.make(HashMap.empty<Realm.RealmLabel, HashMap.HashMap<string, unknown>>())

  const clearDrainingValueIfIdle = (
    r: Realm.RealmLabel,
    key: string
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      const snapMap = yield* Ref.get(withdrawSnapshotsRef)
      const hasSnapshots = Option.match(
        Option.flatMap(HashMap.get(snapMap, r), (inner) => HashMap.get(inner, key)),
        {
          onNone: () => false,
          onSome: (gens) => HashMap.size(gens) > 0
        }
      )
      if (hasSnapshots) {
        return
      }
      yield* Ref.update(drainingValuesRef, (drainMap: DrainingValues) =>
        HashMap.modifyAt(drainMap, r, (realmOpt) =>
          Option.map(realmOpt, (byKey) => HashMap.remove(byKey, key))))
    })

  const setDrainingValue = (
    r: Realm.RealmLabel,
    key: string,
    value: unknown
  ) =>
    Ref.update(drainingValuesRef, (drainMap: DrainingValues) =>
      HashMap.modifyAt(drainMap, r, (realmOpt) => {
        const byKey = Option.getOrElse(realmOpt, () => HashMap.empty<string, unknown>())
        return Option.some(HashMap.set(byKey, key, value))
      }))

  const getSlotDependents = (
    r: Realm.RealmLabel,
    key: string,
    dependentsMap: RealmDependents
  ): ReadonlyArray<Dependent> =>
    Option.getOrElse(
      Option.flatMap(HashMap.get(dependentsMap, r), (byRealm) => HashMap.get(byRealm, key)),
      (): ReadonlyArray<Dependent> => []
    )

  const provide = <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel,
    owner?: ServiceOwner
  ): Effect.Effect<number, ServiceAlreadyRegistered> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const map = yield* Ref.get(store)
      const ctx = Option.getOrElse(HashMap.get(map, r), emptyContext)
      if (Option.isSome(Context.getOption(ctx, tag))) {
        const metaByRealm = yield* Ref.get(metaRef)
        const slot = Option.flatMap(
          HashMap.get(metaByRealm, r),
          (inner) => HashMap.get(inner, tag.key)
        )
        const existingOwner = Option.flatMap(slot, (m) => Option.fromNullishOr(m.owner))
        const sameOwner = Option.isSome(existingOwner)
          && owner !== undefined
          && existingOwner.value.id === owner.id
        // Bare `provide(key)` duplicates still throw; explicit values in-place replace (Cordis).
        const allowReplace = sameOwner && (value as unknown) !== undefined
        if (!allowReplace) {
          const ownerName = Option.flatMap(
            slot,
            (m) => Option.fromNullishOr(m.owner?.name)
          )
          return yield* new ServiceAlreadyRegistered({
            key: tag.key,
            ...(Option.isSome(ownerName) ? { ownerName: ownerName.value } : {})
          })
        }

        const oldGeneration = Option.match(slot, {
          onNone: () => 1,
          onSome: (meta) => meta.generation
        })
        const dependentsMap = yield* Ref.get(dependentsRef)
        const snapshotted = getSlotDependents(r, tag.key, dependentsMap)
        const oldValue = Option.getOrThrow(Context.getOption(ctx, tag)) as S

        yield* setDrainingValue(r, tag.key, oldValue)
        yield* Ref.update(withdrawSnapshotsRef, (snapMap: WithdrawSnapshots) =>
          HashMap.modifyAt(snapMap, r, (realmOpt) => {
            const byKey = Option.getOrElse(
              realmOpt,
              () =>
                HashMap.empty<string, HashMap.HashMap<number, ReadonlyArray<Dependent>>>()
            )
            return Option.some(
              HashMap.modifyAt(byKey, tag.key, (genOpt) => {
                const generations = Option.getOrElse(
                  genOpt,
                  () => HashMap.empty<number, ReadonlyArray<Dependent>>()
                )
                return Option.some(HashMap.set(generations, oldGeneration, snapshotted))
              })
            )
          }))

        const nextGeneration = oldGeneration + 1
        yield* Ref.set(store, HashMap.set(map, r, Context.add(ctx, tag, value)))
        yield* Ref.update(metaRef, (metaMap: RealmMeta) =>
          HashMap.modifyAt(metaMap, r, (realmOpt) => {
            const inner = Option.getOrElse(
              realmOpt,
              () =>
                HashMap.empty<string, SlotMeta>()
            )
            return Option.some(HashMap.set(inner, tag.key, { owner, generation: nextGeneration }))
          }))
        yield* Ref.update(dependentsRef, (depsMap: RealmDependents) =>
          HashMap.modifyAt(depsMap, r, (realmOpt) => {
            const inner = Option.getOrElse(
              realmOpt,
              () => HashMap.empty<string, ReadonlyArray<Dependent>>()
            )
            return Option.some(HashMap.set(inner, tag.key, []))
          }))
        yield* revision.increment()
        return nextGeneration
      }

      yield* Ref.set(store, HashMap.set(map, r, Context.add(ctx, tag, value)))
      yield* Ref.update(metaRef, (metaMap: RealmMeta) =>
        HashMap.modifyAt(metaMap, r, (realmOpt) => {
          const inner = Option.getOrElse(
            realmOpt,
            () => HashMap.empty<string, SlotMeta>()
          )
          return Option.some(HashMap.set(inner, tag.key, { owner, generation: 1 }))
        }))
      yield* revision.increment()
      return 1
    })

  const awaitDependents = (
    dependents: ReadonlyArray<Dependent>
  ): Effect.Effect<void> =>
    Effect.forEach(
      dependents,
      (dependent) => Deferred.await(dependent.unloaded),
      { concurrency: "unbounded" }
    )

  const withdrawAtGeneration = <I, S>(
    tag: Context.Key<I, S>,
    realm: Realm.RealmLabel | undefined,
    generation: number
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const metaByRealm = yield* Ref.get(metaRef)
      const slot = Option.flatMap(
        HashMap.get(metaByRealm, r),
        (inner) => HashMap.get(inner, tag.key)
      )
      const currentGeneration = Option.getOrElse(
        slot,
        (): SlotMeta => ({ owner: undefined, generation: 0 })
      ).generation

      if (generation < currentGeneration) {
        const snapMap = yield* Ref.get(withdrawSnapshotsRef)
        const deps = Option.flatMap(
          HashMap.get(snapMap, r),
          (byKey) => Option.flatMap(HashMap.get(byKey, tag.key), (gens) => HashMap.get(gens, generation))
        )
        yield* awaitDependents(Option.getOrElse(deps, () => []))
        yield* Ref.update(withdrawSnapshotsRef, (snapMap2: WithdrawSnapshots) =>
          HashMap.modifyAt(snapMap2, r, (realmOpt) =>
            Option.map(realmOpt, (byKey) =>
              HashMap.modifyAt(byKey, tag.key, (gensOpt) =>
                Option.map(gensOpt, (gens) =>
                  HashMap.remove(gens, generation))))))
        yield* clearDrainingValueIfIdle(r, tag.key)
        return
      }

      if (generation === currentGeneration) {
        yield* unregister(tag, r)
      }
    })

  const get = <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel,
    options?: { readonly strict?: boolean }
  ): Effect.Effect<S, ServiceNotFound> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const map = yield* Ref.get(store)
      const ctx = Option.getOrElse(HashMap.get(map, r), emptyContext)
      const value = yield* Option.match(Context.getOption(ctx, tag), {
        onNone: () => new ServiceNotFound({ key: tag.key }),
        onSome: (v) => Effect.succeed(v)
      })

      if (options?.strict === true) {
        const metaByRealm = yield* Ref.get(metaRef)
        const slot = Option.flatMap(
          HashMap.get(metaByRealm, r),
          (inner) => HashMap.get(inner, tag.key)
        )
        const owner = Option.flatMap(slot, (m) => Option.fromNullishOr(m.owner))
        if (Option.isSome(owner)) {
          const status = yield* owner.value.status
          // Cordis init gate: hide until Active. Unloading/Disposed still
          // expose the slot so L-Unload consumers can drain (value until unregister).
          if (status === "Loading" || status === "Pending" || status === "Failed") {
            return yield* new ServiceNotFound({ key: tag.key })
          }
        }
      }

      return value
    })

  const unregister = <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)

      yield* Ref.update(tearingDownRef, (map: RealmTearingDown) =>
        HashMap.modifyAt(map, r, (opt) =>
          Option.some(
            HashSet.add(Option.getOrElse(opt, () => HashSet.empty<string>()), tag.key)
          )))
      yield* revision.increment()

      const dependentsMap = yield* Ref.get(dependentsRef)
      const dependents = getSlotDependents(r, tag.key, dependentsMap)

      yield* awaitDependents(dependents)

      yield* Ref.update(
        store,
        (map: RealmStore) => HashMap.modifyAt(map, r, (opt) => Option.map(opt, Context.omit(tag)))
      )
      yield* Ref.update(
        metaRef,
        (map: RealmMeta) =>
          HashMap.modifyAt(map, r, (opt) => Option.map(opt, (inner) => HashMap.remove(inner, tag.key)))
      )
      yield* Ref.update(
        tearingDownRef,
        (map: RealmTearingDown) =>
          HashMap.modifyAt(map, r, (opt) => Option.map(opt, (set) => HashSet.remove(set, tag.key)))
      )
      yield* Ref.update(
        dependentsRef,
        (map: RealmDependents) =>
          HashMap.modifyAt(map, r, (opt) => Option.map(opt, (inner) => HashMap.remove(inner, tag.key)))
      )
      yield* Ref.update(withdrawSnapshotsRef, (snapMap: WithdrawSnapshots) =>
        HashMap.modifyAt(snapMap, r, (realmOpt) => Option.map(realmOpt, (byKey) => HashMap.remove(byKey, tag.key))))
      yield* Ref.update(drainingValuesRef, (drainMap: DrainingValues) =>
        HashMap.modifyAt(drainMap, r, (realmOpt) =>
          Option.map(realmOpt, (byKey) =>
            HashMap.remove(byKey, tag.key))))
      yield* revision.increment()
    })

  const changes = revision.changes

  const isTearingDown = <I2, S2>(
    tag: Context.Key<I2, S2>,
    realm?: Realm.RealmLabel
  ) =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const map = yield* Ref.get(tearingDownRef)
      const set = Option.getOrElse(HashMap.get(map, r), () => HashSet.empty<string>())
      return HashSet.has(set, tag.key)
    })

  const awaitOwnerDependents = (
    ownerId: InstanceId.InstanceId
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      const metaMap = yield* Ref.get(metaRef)
      const dependentsMap = yield* Ref.get(dependentsRef)
      const waits: Array<Effect.Effect<void>> = []
      let marked = false

      for (const [realm, inner] of metaMap) {
        for (const [key, slot] of inner) {
          if (slot.owner?.id !== ownerId) {
            continue
          }
          marked = true
          yield* Ref.update(tearingDownRef, (map: RealmTearingDown) =>
            HashMap.modifyAt(map, realm, (opt) =>
              Option.some(
                HashSet.add(Option.getOrElse(opt, () => HashSet.empty<string>()), key)
              )))
          const byRealm = Option.getOrElse(
            HashMap.get(dependentsMap, realm),
            () => HashMap.empty<string, ReadonlyArray<Dependent>>()
          )
          const dependents = Option.getOrElse(
            HashMap.get(byRealm, key),
            (): ReadonlyArray<Dependent> => []
          )
          for (const dependent of dependents) {
            waits.push(Deferred.await(dependent.unloaded))
          }
        }
      }

      if (marked) {
        yield* revision.increment()
      }
      if (waits.length > 0) {
        yield* Effect.all(waits, { concurrency: "unbounded" })
      }
    })

  const registerDependent = (
    tag: Context.Key<any, any>,
    dependent: Dependent,
    realm?: Realm.RealmLabel
  ) => {
    const r = Realm.resolveRealm(realm)
    return Ref.update(dependentsRef, (map: RealmDependents) =>
      HashMap.modifyAt(map, r, (realmOpt) => {
        const inner = Option.getOrElse(
          realmOpt,
          () => HashMap.empty<string, ReadonlyArray<Dependent>>()
        )
        return Option.some(
          HashMap.modifyAt(inner, tag.key, (depsOpt) =>
            Option.some([
              ...Option.getOrElse(depsOpt, (): ReadonlyArray<Dependent> => []),
              dependent
            ]))
        )
      }))
  }

  const unregisterDependent = (
    tag: Context.Key<any, any>,
    id: InstanceId.InstanceId,
    realm?: Realm.RealmLabel
  ) => {
    const r = Realm.resolveRealm(realm)
    return Ref.update(
      dependentsRef,
      (map: RealmDependents) =>
        HashMap.modifyAt(
          map,
          r,
          (realmOpt) =>
            Option.map(realmOpt, (inner) =>
              HashMap.modifyAt(inner, tag.key, (depsOpt) =>
                Option.map(depsOpt, (deps) =>
                  deps.filter((dep) =>
                    dep.id !== id
                  ))))
        )
    )
  }

  const ownerOf = (
    tag: Context.Key<any, any>,
    realm?: Realm.RealmLabel
  ): Effect.Effect<Option.Option<ServiceOwner>> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const metaByRealm = yield* Ref.get(metaRef)
      return Option.flatMap(
        HashMap.get(metaByRealm, r),
        (inner) => Option.flatMap(HashMap.get(inner, tag.key), (slot) => Option.fromNullishOr(slot.owner))
      )
    })

  const notify = (): Effect.Effect<void> => revision.increment()

  const drainingValueOf = <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ): Effect.Effect<Option.Option<S>> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const drainMap = yield* Ref.get(drainingValuesRef)
      return Option.flatMap(
        HashMap.get(drainMap, r),
        (byKey) =>
          Option.map(
            HashMap.get(byKey, tag.key),
            (value) => value as S
          )
      )
    })

  return {
    provide,
    withdrawAtGeneration,
    get,
    unregister,
    changes,
    isTearingDown,
    registerDependent,
    unregisterDependent,
    ownerOf,
    drainingValueOf,
    notify,
    awaitOwnerDependents
  }
}).pipe(Effect.provide(Revision.layer))

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
