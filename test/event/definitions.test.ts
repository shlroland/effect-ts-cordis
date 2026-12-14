import { Events as CoreEvents } from "@etsc/core"
import { Events } from "@etsc/event"
import { expect, test } from "bun:test"
import { Effect } from "effect"

const Changed = Symbol("changed")
const definitions = {
  Created: Events.define<{ readonly id: string }>()("test/created"),
  Changed: Events.define<number, "rejected">()(Changed)
}
const Hooks = Events.group(definitions)
type LocalEvents = Events.ToEventMap<typeof Hooks>

test("group keys and existing string listeners dispatch through the same hub", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const hub = yield* CoreEvents.make<LocalEvents>()
    const seen: Array<string> = []
    yield* hub.on("test/created", ({ id }) => Effect.sync(() => seen.push(id)))
    yield* hub.on(Hooks.Created, ({ id }) => Effect.sync(() => seen.push(id)))
    yield* hub.serial(Hooks.Created, { id: "first" })
    yield* hub.serial("test/created", { id: "second" })
    expect(seen).toEqual(["first", "first", "second", "second"])
  }))))

test("symbol identity and typed hook failures survive grouping", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const hub = yield* Events.make<Events.ToEventMap<typeof definitions>>()
    expect(Hooks.Changed).toBe(Changed)
    yield* hub.on(Changed, (n) => n < 0 ? Effect.fail("rejected" as const) : Effect.void)
    const failure: "rejected" = yield* Effect.flip(hub.serial(Hooks.Changed, -1))
    expect(failure).toBe("rejected")
  }))))

test("groups reject duplicate dispatch keys and preserve distinct symbols with the same description", () => {
  const first = Symbol("update")
  const second = Symbol("update")
  const keys = Events.group({ First: Events.define<number>()(first), Second: Events.define<string>()(second) })
  expect(keys.First).not.toBe(keys.Second)
  expect(() => Events.group({ A: definitions.Created, B: definitions.Created })).toThrow("test/created")
})
