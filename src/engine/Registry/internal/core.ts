import { Context, Deferred, Effect, HashMap, HashSet, Layer, Option, Ref, Schema, type Stream } from "effect"
import type * as InstanceId from "../../Instance/internal/id.ts"
import * as Realm from "./realm.ts"
import * as Revision from "./revision.ts"

export { DefaultRealm, type RealmLabel, resolveRealm } from "./realm.ts"

export class ServiceNotFound extends Schema.TaggedError<ServiceNotFound>()("ServiceNotFound", {
  /** Context / Plugin service key string (`tag.key`). */
  key: Schema.String
}) {}

export interface Dependent {
  readonly id: InstanceId.InstanceId
  readonly unloaded: Deferred.Deferred<void>
}

type RealmStore = HashMap.HashMap<Realm.RealmLabel, Context.Context<any>>
type RealmTearingDown = HashMap.HashMap<Realm.RealmLabel, HashSet.HashSet<string>>
type RealmDependents = HashMap.HashMap<
  Realm.RealmLabel,
  HashMap.HashMap<string, ReadonlyArray<Dependent>>
>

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
  readonly provide: <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel
  ) => Effect.Effect<void>
  readonly get: <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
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
}

/** Effect Context tag for the app-scoped Registry (one per runtime tree). */
export const Registry: Context.Service<Registry, Registry> = Context.Service(
  "effect-ts-cordis/Registry"
)

const emptyContext = (): Context.Context<any> => Context.empty() as Context.Context<any>

export const make: Effect.Effect<Registry> = Effect.gen(function*() {
  const revision = yield* Revision.Revision

  const store = yield* Ref.make(HashMap.empty<Realm.RealmLabel, Context.Context<any>>())
  const tearingDownRef = yield* Ref.make(
    HashMap.empty<Realm.RealmLabel, HashSet.HashSet<string>>()
  )
  const dependentsRef = yield* Ref.make(
    HashMap.empty<Realm.RealmLabel, HashMap.HashMap<string, ReadonlyArray<Dependent>>>()
  )

  const provide = <I, S>(
    tag: Context.Key<I, S>,
    value: S,
    realm?: Realm.RealmLabel
  ): Effect.Effect<void> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      yield* Ref.update(store, (map: RealmStore) => {
        const ctx = Option.getOrElse(HashMap.get(map, r), emptyContext)
        return HashMap.set(map, r, Context.add(ctx, tag, value))
      })
      yield* revision.increment()
    })

  const get = <I, S>(
    tag: Context.Key<I, S>,
    realm?: Realm.RealmLabel
  ): Effect.Effect<S, ServiceNotFound> =>
    Effect.gen(function*() {
      const r = Realm.resolveRealm(realm)
      const map = yield* Ref.get(store)
      const ctx = Option.getOrElse(HashMap.get(map, r), emptyContext)
      return yield* Option.match(Context.getOption(ctx, tag), {
        onNone: () => new ServiceNotFound({ key: tag.key }),
        onSome: (value) => Effect.succeed(value)
      })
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

  return { provide, get, unregister, changes, isTearingDown, registerDependent, unregisterDependent }
}).pipe(Effect.provide(Revision.layer))

/** Default Layer: construct a Registry and bind it to {@link Registry}. */
export const layer: Layer.Layer<Registry> = Layer.effect(Registry, make)
