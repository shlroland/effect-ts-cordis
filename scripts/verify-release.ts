import { App, Events, MountSettings, Plugin } from "@etsc/core"
import { Context } from "@etsc/core/bridge/index"
import { EventFeed, Events as PackageEvents, SubscriptionRef } from "@etsc/event"
import * as Feed from "@etsc/event/EventFeed"
import { SubscriptionRef as EffectSubscriptionRef } from "effect"
import * as Legacy from "effect-ts-cordis"
import { Context as LegacyContext } from "effect-ts-cordis/bridge/index"
import type * as LegacyEvents from "effect-ts-cordis/engine/Events"
import { strict as assert } from "node:assert"
import { dirname } from "node:path"

declare module "@etsc/event/event-map" {
  interface EventMap {
    feedReady: { payload: string; error: never }
  }
}

declare module "effect-ts-cordis/engine/Events/EventMap" {
  interface EventMap {
    legacyReady: { payload: { ok: boolean }; error: never }
  }
}

declare module "@etsc/core/event-map" {
  interface EventMap {
    ready: { payload: number; error: never }
  }
}

export function checkEventTypes(core: Events.Events, legacy: LegacyEvents.Events, events: PackageEvents.Events): void {
  void events.emit("legacyReady", { ok: true })
  void events.emit("ready", 1)
  void core.emit("feedReady", "ready")
  void legacy.emit("feedReady", "ready")
  // @ts-expect-error The standalone package shares the core event map.
  void events.emit("ready", "wrong")
  void core.emit("legacyReady", { ok: true })
  void core.emit("ready", 1)
  void legacy.emit("ready", 1)
  void legacy.emit("legacyReady", { ok: true })
  // @ts-expect-error The new event requires a number.
  void legacy.emit("ready", "wrong")
  // @ts-expect-error The old event requires a boolean payload property.
  void core.emit("legacyReady", { ok: 1 })
}

assert.equal(Legacy.App, App)
assert.equal(PackageEvents.Events, Events.Events)
assert.equal(PackageEvents.make, Events.make)
assert.equal(PackageEvents.define, Events.define)
assert.equal(PackageEvents.group, Events.group)
assert.equal(EventFeed.make, Feed.make)
assert.equal(SubscriptionRef, EffectSubscriptionRef)
assert.equal(Legacy.Events, Events)
assert.equal(Legacy.MountSettings, MountSettings)
assert.equal(Legacy.Plugin, Plugin)
assert.equal(LegacyContext, Context)

const legacySource = dirname(Bun.resolveSync("effect-ts-cordis", import.meta.dir))
const coreSource = dirname(Bun.resolveSync("@etsc/core", import.meta.dir))
const coreManifest = await Bun.file(`${coreSource}/../package.json`).json()
assert.equal(coreManifest.dependencies["@etsc/event"], process.argv[2])
const manifest = await Bun.file(`${legacySource}/../package.json`).json()
assert.equal(manifest.dependencies["@etsc/core"], process.argv[2])

for await (const path of new Bun.Glob("**/*.ts").scan(legacySource)) {
  const subpath = path.slice(0, -3)
  const legacy = await import(`effect-ts-cordis/${subpath}`)
  const core = await import(`@etsc/core/${subpath}`)
  assert.deepEqual(Object.keys(legacy).sort(), Object.keys(core).sort(), subpath)
  for (const key of Object.keys(legacy)) {
    assert.equal(legacy[key], core[key], `${subpath}.${key}`)
  }
}
