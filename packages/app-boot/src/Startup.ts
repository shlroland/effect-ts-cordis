import { Effect, Exit, Schema, Scope } from "effect"

export interface ProfileBootOptions {
  readonly profileDir: string
  readonly installAnchor?: string
  readonly name?: string
}

export class UnknownProfilePlugins extends Schema.TaggedError<UnknownProfilePlugins>()("UnknownProfilePlugins", {
  path: Schema.String,
  entries: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
}) {
  override get message() {
    const plugins = this.entries.map(({ id, name }) => `${id} (${name})`).join(", ")
    return `${this.path}: cannot load plugins ${plugins}`
  }
}

/** Keep a successful launch in the caller's scope and clean up a failed launch before returning. */
export const inStartupScope = <A, E, R>(startup: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const parent = yield* Effect.scope
      const scope = yield* Scope.fork(parent)
      return yield* restore(startup).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)
      )
    })
  )
