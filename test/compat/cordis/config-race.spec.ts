import { describe, expect, test } from "bun:test"
import { type CompatContext, withRoot } from "./harness.ts"

describe("Cordis config writes during update", () => {
  test("a same-turn restart keeps the config of the queued update", () =>
    withRoot(async (root) => {
      const applied: Array<string> = []
      const mount = await root.plugin((_ctx, config: string) => {
        applied.push(config)
      }, "initial")

      const update = mount.update("new")
      await Promise.all([update, mount.restart()])

      expect(applied).toEqual(["initial", "new"])
      expect(mount.rawConfig).toBe("new")
      expect(mount.effectiveConfig).toBe("new")
    }))

  test("a later rawConfig write wins before a queued reload starts", () =>
    withRoot(async (root) => {
      const applied: Array<string> = []
      const mount = await root.plugin((_ctx, config: string) => {
        applied.push(config)
      }, "initial")

      const update = mount.update("queued")
      mount.rawConfig = "latest"
      await update

      expect(applied).toEqual(["initial", "latest"])
      expect(mount.rawConfig).toBe("latest")
      expect(mount.effectiveConfig).toBe("latest")
    }))

  test("a delayed next cannot write config after disposal", () =>
    withRoot(async (root) => {
      const release = Promise.withResolvers<void>()
      const mount = await root.plugin((ctx) => {
        ctx.on("internal/update", async (_value: string, next: () => unknown) => {
          await release.promise
          return next()
        })
      }, "initial")

      const update = mount.update("pending")
      await mount.dispose()
      const rawAfterDisposal = mount.rawConfig
      release.resolve()
      await expect(Promise.resolve(update)).rejects.toThrow()
      expect(mount.rawConfig).toBe(rawAfterDisposal)
    }))

  for (const reload of [false, true]) {
    test(`a listener cannot commit config once disposal starts (reload: ${reload})`, () =>
      withRoot(async (root) => {
        const release = Promise.withResolvers<void>()
        const mount = await root.plugin((ctx) => {
          ctx.on("internal/update", async (_value: string, next: () => unknown) => {
            await release.promise
            if (reload) return next()
          })
        }, "initial")

        const update = Promise.resolve(mount.update("pending")).then(() => "accepted", () => "rejected")
        const closing = mount.dispose()
        release.resolve()
        await closing
        if (reload) expect(await update).toBe("rejected")
        else await update
        expect(mount.rawConfig).toBe("initial")
      }))

    test(`a later rawConfig write survives a pending update listener (reload: ${reload})`, () =>
      withRoot(async (root) => {
        const release = Promise.withResolvers<void>()
        const applied: Array<string> = []
        const mount = await root.plugin((ctx, config: string) => {
          applied.push(config)
          ctx.on("internal/update", async (_value: string, next: () => unknown) => {
            await release.promise
            if (reload) return next()
          })
        }, "initial")

        const update = mount.update("pending")
        mount.rawConfig = "latest"
        release.resolve()
        await update

        expect(mount.rawConfig).toBe("latest")
        if (!reload) {
          expect(mount.effectiveConfig).toBe("initial")
          expect(applied).toEqual(["initial"])
          await mount.restart()
        }
        expect(applied).toEqual(["initial", "latest"])
        expect(mount.effectiveConfig).toBe("latest")
      }))
  }
})

for (const callNext of [true, false]) {
  test(`a delayed update cannot change the replacement component (next: ${callNext})`, () =>
    withRoot(async (root) => {
      const release = Promise.withResolvers<void>()
      const applied: Array<string> = []
      const previous = (ctx: CompatContext) => {
        ctx.on("internal/update", async (_value: string, next: () => unknown) => {
          await release.promise
          if (callNext) return next()
        })
      }
      const mounted = await root.plugin(previous, "initial")
      const updating = Promise.resolve(mounted.update("obsolete"))
      root.registry.replace(previous, {
        Config(value: string) {
          if (value === "obsolete") throw new Error("invalid replacement config")
          return value
        },
        apply(_ctx: CompatContext, config: string) {
          applied.push(config)
        }
      })
      await mounted.await()
      release.resolve()
      await updating
      await mounted.await()
      expect(applied).toEqual(["initial"])
      expect(mounted.rawConfig).toBe("initial")
      expect(mounted.effectiveConfig).toBe("initial")
    }))
}

test("root restart settles without leaving a reload request", () =>
  withRoot(async (root) => {
    const active = await root.plugin(() => {})
    expect(await root.fiber.restart()).toBe(root.fiber)
    expect(root.fiber.inertia).toBeUndefined()
    expect(await root.fiber.await()).toBe(root.fiber)
    expect(await active.await()).toBe(active)
  }))

for (const mode of ["standard", "function", "transform", "hook"] as const) {
  test(`rejecting async config remains a synchronous error and never escapes the update (${mode})`, () =>
    withRoot(async (root) => {
      const validate = (value: unknown) => value === "invalid" ? Promise.reject(new Error("rejected")) : value
      const component = {
        Config: mode === "standard" ?
          {
            "~standard": {
              version: 1,
              vendor: "test",
              validate: (value: unknown) => value === "invalid" ? validate(value) : { value }
            }
          } :
          mode === "function"
          ? validate
          : mode === "transform"
          ? () => "initial"
          : undefined,
        apply() {}
      }
      const mount = await root.plugin(component, "initial", undefined, {
        transformConfig: (_ctx, value) => mode === "transform" ? validate(value) : value
      })
      const stop = mode === "hook"
        ? root.on("internal/config", async () => {
          throw new Error("rejected")
        }, true)
        : undefined
      expect(() => mount.update("invalid")).toThrow("expected synchronous config")
      await Bun.sleep(5)
      stop?.()
      expect(mount.rawConfig).toBe("initial")
      expect(mount.effectiveConfig).toBe("initial")
      await mount.update("valid")
      expect(mount.rawConfig).toBe("valid")
    }))
}
