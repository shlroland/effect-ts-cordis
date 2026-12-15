import { Instance, Plugin } from "@etsc/core"
import { Clock, Effect, Ref } from "effect"

export const Ping = Plugin.service("etscPing")<{
  readonly instance: Instance.Instance
  readonly startedAt: number
  readonly ping: Effect.Effect<string>
}>()

export const PingLive = Plugin.effect(Ping, function*() {
  const instance = yield* Instance.Current
  const startedAt = yield* Clock.currentTimeMillis
  const count = yield* Ref.make(0)
  const label = `${instance.name} · Instance #${instance.id}`
  const ping = Ref.updateAndGet(count, (n) => n + 1).pipe(
    Effect.map((n) => `pong #${n} · ${label}`)
  )
  return { instance, startedAt, ping }
})
