import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as MountSettings from "../../packages/core/src/engine/MountSettings.ts"
import * as ServiceConfig from "../../packages/core/src/engine/ServiceConfig.ts"
import { run } from "../utils/run.ts"

describe("ServiceConfig", () => {
  test("get reads a fresh merge of the registered fragment snapshot", () => {
    const fragment = { timeout: 5 }
    const settings = MountSettings.intercept(MountSettings.make(), "database", fragment)
    const read = ServiceConfig.make(settings).get("database")
    fragment.timeout = 10

    const first = run(read)
    expect(first).toEqual({ timeout: 5 })
    expect(run(read)).not.toBe(first)
  })

  test("get returns empty object when settings have no intercepts", () => {
    run(
      Effect.gen(function*() {
        const cfg = yield* ServiceConfig.ServiceConfig
        expect(yield* cfg.get("database")).toEqual({})
      }).pipe(
        Effect.provideService(ServiceConfig.ServiceConfig, ServiceConfig.make(MountSettings.make()))
      )
    )
  })

  test("get returns merged resolveConfig from make(settings)", () => {
    run(
      Effect.gen(function*() {
        const cfg = yield* ServiceConfig.ServiceConfig
        expect(yield* cfg.get("database")).toEqual({ timeout: 5, retries: 2 })
      }).pipe(
        Effect.provideService(
          ServiceConfig.ServiceConfig,
          ServiceConfig.make(
            MountSettings.intercept(
              MountSettings.intercept(MountSettings.make(), "database", { timeout: 5 }),
              "database",
              { retries: 2 }
            )
          )
        )
      )
    )
  })

  test("get is scoped to the service name", () => {
    run(
      Effect.gen(function*() {
        const cfg = yield* ServiceConfig.ServiceConfig
        expect(yield* cfg.get("database")).toEqual({ timeout: 5 })
        expect(yield* cfg.get("logger")).toEqual({ level: "info" })
      }).pipe(
        Effect.provideService(
          ServiceConfig.ServiceConfig,
          ServiceConfig.make(
            MountSettings.intercept(
              MountSettings.intercept(MountSettings.make(), "database", { timeout: 5 }),
              "logger",
              { level: "info" }
            )
          )
        )
      )
    )
  })
})
