import { Context, Effect, Layer, PubSub, type Scope, Stream } from "effect"
import type { Instance } from "../../Instance/internal/lifecycle.ts"
import type { RealmLabel } from "./realm.ts"

export type SelectConsumer = (instance: Instance, name: string, realm: RealmLabel) => boolean

interface Watcher {
  readonly accepts: (select: SelectConsumer) => boolean
  revision: number
}

export interface Changes {
  readonly changes: Stream.Stream<number>
  readonly currentRevision: () => number
  readonly notify: (select?: SelectConsumer) => Effect.Effect<void>
  readonly watch: (accepts: Watcher["accepts"]) => Effect.Effect<Stream.Stream<number>, never, Scope.Scope>
}

export const Changes: Context.Service<Changes, Changes> = Context.Service(
  "effect-ts-cordis/Registry/Changes"
)

export const make: Effect.Effect<Changes> = Effect.gen(function*() {
  const revisions = yield* PubSub.unbounded<number>({ replay: 1 })
  let revision = 0
  yield* PubSub.publish(revisions, revision)

  const watchers = new Set<Watcher>()
  let globalRevision = 0
  const changes = Stream.fromPubSub(revisions)
  const notify = (select?: SelectConsumer) =>
    Effect.sync(() => {
      const selected = select === undefined ? undefined : [...watchers].filter((watcher) => watcher.accepts(select))
      revision += 1
      if (selected === undefined) globalRevision = revision
      else for (const watcher of selected) watcher.revision = revision
      PubSub.publishUnsafe(revisions, revision)
    })

  return {
    changes,
    // Replay the last matching revision, even when an unrelated notification
    // raced with a consumer moving from its initial check to subscription.
    watch: (accepts) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const watcher = { accepts, revision }
          watchers.add(watcher)
          return watcher
        }),
        (watcher) => Effect.sync(() => watchers.delete(watcher))
      ).pipe(Effect.map((watcher) =>
        changes.pipe(
          Stream.map(() => Math.max(globalRevision, watcher.revision)),
          Stream.changes
        )
      )),
    currentRevision: () => revision,
    notify
  }
})

export const layer: Layer.Layer<Changes> = Layer.effect(Changes, make)
