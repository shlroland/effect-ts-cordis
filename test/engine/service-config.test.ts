import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as EngineContext from "../../src/engine/EngineContext.ts"
import * as ServiceConfig from "../../src/engine/ServiceConfig.ts"
import { run } from "../utils/run.ts"

describe("ServiceConfig", () => {
  test("get returns empty object when context has no intercepts", () => {
    run(Effect.gen(function*() {
      const cfg = yield* ServiceConfig.ServiceConfig.pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(EngineContext.make()))
      )
      expect(yield* cfg.get("database")).toEqual({})
    }))
  })

  test("get returns merged resolveConfig from make(ctx)", () => {
    run(Effect.gen(function*() {
      const ctx = EngineContext.intercept(
        EngineContext.intercept(EngineContext.make(), "database", { timeout: 5 }),
        "database",
        { retries: 2 }
      )
      const cfg = yield* ServiceConfig.ServiceConfig.pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      expect(yield* cfg.get("database")).toEqual({ timeout: 5, retries: 2 })
    }))
  })

  test("get is scoped to the service name", () => {
    run(Effect.gen(function*() {
      const ctx = EngineContext.intercept(
        EngineContext.intercept(EngineContext.make(), "database", { timeout: 5 }),
        "logger",
        { level: "info" }
      )
      const cfg = yield* ServiceConfig.ServiceConfig.pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(ctx))
      )
      expect(yield* cfg.get("database")).toEqual({ timeout: 5 })
      expect(yield* cfg.get("logger")).toEqual({ level: "info" })
    }))
  })
})
