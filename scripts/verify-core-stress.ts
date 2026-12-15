import { Cordis } from "@etsc/core"
import { strict as assert } from "node:assert"

// Reproduce a failing round with bun scripts/verify-core-stress.ts <seed> 1.
const start = Number(process.argv[2] ?? 1)
const count = Number(process.argv[3] ?? 64)
assert(Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(count) && count > 0)
const totals = { rounds: 0, operations: 0, replacements: 0, loads: 0, cleanups: 0, events: 0 }

const exercise = async (seed: number) => {
  let state = seed
  const random = (limit: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % limit
  }
  const root = new Cordis.Context()
  const caller = root.extend({ tag: seed }).isolate("db").intercept("db", { tag: seed })
  const withdraw = caller.provide("db", seed)
  const live = new Set<number>()
  const delivered: Array<number> = []
  const removed: Array<number> = []
  let current = 0
  let applied: [number, number] | undefined
  const component = (revision: number) => ({
    name: `worker-${revision}`,
    inject: ["db"],
    async apply(ctx: Cordis.Context, value: number) {
      assert.equal(ctx.get("db"), seed)
      assert.equal(Reflect.get(ctx, "tag"), seed)
      assert.equal(live.size, 0)
      const id = ++current
      live.add(id)
      totals.loads++
      applied = [revision, value]
      ctx.once("notice", () => {
        delivered.push(id)
      })
      ctx.effect(() => async () => {
        if ((id + seed) % 3 === 0) await Promise.resolve()
        removed.push(id)
        live.delete(id)
        totals.cleanups++
      })
      if ((id + seed) % 4 === 0) await Promise.resolve()
    }
  })
  let revision = 0
  let config = 0
  let latest = component(revision)
  try {
    const mounted = await caller.plugin(latest, config)
    for (let batch = 0; batch < 20; batch++) {
      const operations: Array<unknown> = []
      const width = 1 + random(9)
      for (let j = 0; j < width; j++) {
        totals.operations++
        const action = random(10)
        if (action < 5) operations.push(mounted.update(++config))
        else if (action < 7) operations.push(mounted.restart())
        else if (action < 9) {
          const next = component(++revision)
          assert.deepEqual(root.registry.replace(latest, next), [mounted])
          latest = next
          totals.replacements++
        } else caller.reflect.notify(["db"])
        const delay = random(32)
        if (delay === 0) await Bun.sleep(0)
        else if (delay < 9) await Promise.resolve()
      }
      await Promise.all(operations)
      await mounted.await()
      assert.equal(mounted.state, Cordis.FiberState.ACTIVE)
      assert.equal(mounted.rawConfig, config)
      assert.equal(mounted.effectiveConfig, config)
      assert.deepEqual([...live], [current])
      assert.equal(root.registry.size, 1)
      assert.deepEqual(applied, [revision, config])
      const seen = delivered.at(-1) === current
      const before = delivered.length
      root.emit("notice")
      root.emit("notice")
      assert.equal(delivered.length, before + (seen ? 0 : 1))
      assert.equal(delivered.at(-1), current)
    }
    if (seed % 3 === 0) await Promise.all([withdraw(), mounted.dispose(), mounted.dispose(), root.fiber.dispose()])
    else if (seed % 3 === 1) await Promise.all([mounted.dispose(), root.fiber.dispose(), withdraw()])
    else await root.fiber.dispose()
    assert.equal(mounted.state, Cordis.FiberState.DISPOSED)
    assert.equal(live.size, 0)
    assert.deepEqual(removed, Array.from({ length: current }, (_, i) => i + 1))
    assert.equal(root.registry.size, 0)
    assert.equal(caller.get("db"), undefined)
    assert.equal(root.get("db"), undefined)
    totals.events += delivered.length
    totals.rounds++
  } finally {
    await root.fiber.dispose()
  }
}

for (let index = 0; index < count; index++) {
  const seed = start + index
  const timeout = setTimeout(() => {
    process.stderr.write(`Timed out running seed ${seed}\n`)
    process.exit(1)
  }, 15_000)
  try {
    await exercise(seed)
  } catch (error) {
    process.stderr.write(`Failed running seed ${seed}\n`)
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
assert.equal(totals.loads, totals.cleanups)
process.stdout.write(`${JSON.stringify({ start, ...totals })}\n`)
