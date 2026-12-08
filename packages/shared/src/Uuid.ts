import { Context, Effect } from "effect"
import { SecureRandom } from "effect/crypto"

export const Uuid = Context.Reference<{
  readonly v4: Effect.Effect<string>
}>("@etsc/shared/Uuid", {
  defaultValue: () => ({
    v4: Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()).pipe(
      Effect.provide(SecureRandom.layerWebCrypto)
    )
  })
})

export const v4: Effect.Effect<string> = Effect.flatMap(Uuid, (uuid) => uuid.v4)
