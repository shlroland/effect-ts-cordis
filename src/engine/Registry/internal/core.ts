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
  readonly name: string
  readonly status: Effect.Effect<InstanceStatus>
}

interface SlotMeta {
  readonly owner: ServiceOwner | undefined
}

type RealmStore = HashMap.HashMap<Realm.RealmLabel, Context.Context<any>>
type RealmTearingDown = HashMap.HashMap<Realm.RealmLabel, HashSet.HashSet<string>>
type RealmDependents = HashMap.HashMap<
  Realm.RealmLabel,
  HashMap.HashMap<string, ReadonlyArray<Dependent>>
>
type RealmMeta = HashMap.HashMap<Realm.RealmLabel, HashMap.HashMap<string, SlotMeta>>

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
   * Fails with {@link ServiceAlreadyRegistered} if the slot is occupied (Cordis parity).
   * Replace = `unregister` then `provide`.
   */
  readonly provide: <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel,
    owner?: ServiceOwner
  ) => Effect.Effect<void, ServiceAlreadyRegistered>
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
  /**
   * Bump `changes` without mutating slots (Cordis: fiber → Active notifies inject waiters
   * that strict gets may now succeed).
   */
  readonly notify: () => Effect.Effect<void>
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

  const provide = <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel,
    owner?: ServiceOwner
  ): Effect.Effect<void, ServiceAlreadyRegistered> =>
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
        const ownerName = Option.flatMap(
          slot,
          (m) => Option.fromNullishOr(m.owner?.name)
        )
        return yield* new ServiceAlreadyRegistered({
          key: tag.key,
          ...(Option.isSome(ownerName) ? { ownerName: ownerName.value } : {})
        })
      }

      yield* Ref.set(store, HashMap.set(map, r, Context.add(ctx, tag, value)))
      yield* Ref.update(metaRef, (metaMap: RealmMeta) =>
        HashMap.modifyAt(metaMap, r, (realmOpt) => {
          const inner = Option.getOrElse(
            realmOpt,
            () => HashMap.empty<string, SlotMeta>()
          )
          return Option.some(HashMap.set(inner, tag.key, { owner }))
        }))
      yield* revision.increment()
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
          if (status !== "Active") {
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
      const byRealm = Option.getOrElse(
        HashMap.get(dependentsMap, r),
        () => HashMap.empty<string, ReadonlyArray<Dependent>>()
      )
      const dependents = Option.getOrElse(
        HashMap.get(byRealm, tag.key),
        (): ReadonlyArray<Dependent> => []
      )

      yield* Effect.forEach(
        dependents,
        (dependent) => Deferred.await(dependent.unloaded),
        { concurrency: "unbounded" }
      )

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

  return {
    provide,
    get,
    unregister,
    changes,
    isTearingDown,
    registerDependent,
    unregisterDependent,
    ownerOf,
    notify
  }
}).pipe(Effect.provide(Revision.layer))

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
