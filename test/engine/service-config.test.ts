import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as EngineContext from "../../src/engine/EngineContext.ts"
import * as ServiceConfig from "../../src/engine/ServiceConfig.ts"
import { run } from "../utils/run.ts"

describe("ServiceConfig", () => {
  test("get returns empty object when context has no intercepts", () => {
    run(Effect.gen(function*() {
      const ctx = EngineContext.make()
      const result = yield* ServiceConfig.get("database").pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      expect(result).toEqual({})
    }))
  })

  test("get returns merged resolveConfig from make(ctx)", () => {
    run(Effect.gen(function*() {
      const ctx = EngineContext.intercept(
        EngineContext.intercept(EngineContext.make(), "database", { timeout: 5 }),
        "database",
        { retries: 2 }
      )
      const result = yield* ServiceConfig.get("database").pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      expect(result).toEqual({ timeout: 5, retries: 2 })
    }))
  })

  test("get is scoped to the service name", () => {
    run(Effect.gen(function*() {
      const ctx = EngineContext.intercept(
        EngineContext.intercept(EngineContext.make(), "database", { timeout: 5 }),
        "logger",
        { level: "info" }
      )
      const db = yield* ServiceConfig.get("database").pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      const log = yield* ServiceConfig.get("logger").pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      expect(db).toEqual({ timeout: 5 })
      expect(log).toEqual({ level: "info" })
    }))
  })
})
