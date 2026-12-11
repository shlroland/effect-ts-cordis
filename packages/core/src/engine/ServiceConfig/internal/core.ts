import { Context, Effect } from "effect"
import * as EC from "../../EngineContext.ts"

export interface ServiceConfig {
  readonly get: (name: string) => Effect.Effect<EC.InterceptFragment>
}

export const ServiceConfig: Context.Service<ServiceConfig, ServiceConfig> = Context.Service(
  "effect-ts-cordis/ServiceConfig"
)

export const make = (ctx: EC.EngineContext): ServiceConfig => ({
  get: (name) => Effect.sync(() => EC.resolveConfig(ctx, name))
})
