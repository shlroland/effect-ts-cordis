import { Context, Effect } from "effect"
import * as MountSettings from "../../MountSettings.ts"

export interface ServiceConfig {
  readonly get: (name: string) => Effect.Effect<MountSettings.InterceptFragment>
}

export const ServiceConfig: Context.Service<ServiceConfig, ServiceConfig> = Context.Service(
  "effect-ts-cordis/ServiceConfig"
)

export const make = (settings: MountSettings.MountSettings): ServiceConfig => ({
  get: (name) => Effect.sync(() => MountSettings.resolveConfig(settings, name))
})
