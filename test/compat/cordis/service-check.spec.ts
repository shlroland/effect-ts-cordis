import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "../../../packages/core/src/bridge/Service.ts"
import { withRoot } from "./harness.ts"

test.each(["plain", "callable"])("%s Service gates injection with its readiness hook", async (kind) => {
  let ready = false
  class Gate extends Service {
    static override readonly provide = "gate"
    get ready() {
      return ready
    }

    [Service.check]() {
      return this.ready
    }
  }
  class CallableGate extends Gate {
    [Service.invoke]() {
      return this.ready
    }
  }

  await withRoot(async (root) => {
    await root.use(kind === "plain" ? Gate : CallableGate)
    let loads = 0
    const consumer = root.inject(["gate"], () => {
      loads++
    })
    await consumer.await()
    expect(Effect.runSync(consumer.status)).toBe("Pending")
    expect(loads).toBe(0)

    ready = true
    root.reflect.notify(["gate"])
    await consumer.await()
    expect(Effect.runSync(consumer.status)).toBe("Active")
    expect(loads).toBe(1)
  })
})
