/**
 * Upstream: cordiverse/cordis packages/core/tests/utils.ts (C0/C1 subset).
 */
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import type { CompatContext } from "./harness.ts"
import { withRoot } from "./harness.ts"

export const sleep = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const event = "custom-event"

/**
 * Cordis `withTimers` — C0 uses real time (no fake timers).
 * `fn` receives the live root; teardown via {@link withRoot}.
 */
export const withTimers = (fn: (root: CompatContext) => Promise<void>) => () => withRoot(fn)

/** Cordis test Counter — tracker + effect so use-site ctx rebinds. */
export class Counter {
  value = 0

  constructor(public ctx: CompatContext) {
    Object.defineProperty(this, Service.tracker, {
      value: { associate: "counter", property: "ctx" },
      configurable: true
    })
  }

  increase() {
    return this.ctx.effect(() => {
      this.value++
      return () => {
        this.value--
      }
    })
  }
}
