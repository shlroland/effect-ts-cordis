# @etsc/event

Choose a mechanism by what the publisher needs from the consumer. This package has one peer dependency, Effect. It works independently of the plugin runtime.

| Export            | Use it for                  | Delivery                                                                                               |
| ----------------- | --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Events`          | Plugin hooks and middleware | Register scoped listeners with `on`. Dispatch via `emit`, `serial`, `parallel`, `bail` or `waterfall`. |
| `SubscriptionRef` | Observable state            | Effect's native `SubscriptionRef`. Each subscription starts with the current value.                    |
| `EventFeed`       | Live notifications          | Each subscription receives future events in order and has a separate bounded buffer.                   |

## Live notifications

```ts
import { EventFeed } from "@etsc/event"
import { Effect, Stream } from "effect"

const read = Effect.scoped(Effect.gen(function*() {
  const feed = yield* EventFeed.make<string>({ capacity: 16 })
  const stream = yield* feed.subscribe
  yield* feed.publish("ready")
  yield* feed.close
  return yield* Stream.runCollect(stream)
}))
```

- `capacity` is a positive safe integer counting events per subscription. The stream starts buffering when `subscribe` completes. It has one consumer. Subscribe again for an independent reader.
- Use `const { events, check } = yield* feed.open` when you need to load a snapshot before reading. Run `yield* check` after loading to detect overflow without consuming events. The stream still reports overflow if it happens later.
- Publication never waits for a reader. If a buffer fills, the next publication removes that subscriber, discards its backlog and fails its stream with `EventFeed.OverflowError`. Reconnect and refresh application state to recover. Events are passed by reference, so treat their payloads as immutable.
- Closing a subscriber scope discards that subscription's buffer. Closing the feed or its owner scope lets remaining subscribers drain accepted events. Publishing after closure has no effect and new subscriptions end immediately.
- Use `EventFeed.Publisher<A>` and `EventFeed.Subscriber<A>` to narrow the types exposed to callers.

## Public plugin hooks

Define a namespaced event once in the package that owns it. Export the interface and extend the ambient map in the same module. Include that module in the plugin's public entry point so its consumers see the declaration.

```ts
import { Events } from "@etsc/event"
import { Effect } from "effect"

export const MemoryEvents = Events.group({
  Created: Events.define<{ readonly id: string }>()("memory/created")
})

export interface MemoryEvents extends Events.ToEventMap<typeof MemoryEvents> {}

declare module "@etsc/event/event-map" {
  interface EventMap extends MemoryEvents {}
}

export const listen = Effect.gen(function*() {
  const events = yield* Events.Events
  yield* events.on(MemoryEvents.Created, ({ id }) => Effect.log(id))
})
```

`Events.define<Payload, Error>()(key)` defaults the listener error to `never`. Use a string literal or a unique symbol bound to a constant, such as `const Created = Symbol("created")`. Export the same symbol to all consumers that need it.

`Events.group` returns a frozen object of dispatch keys. Duplicate keys within a group throw at construction. Here `MemoryEvents.Created === "memory/created"`, so existing string listeners receive the same events. Pass the key directly to `on`, `serial` and the other dispatch methods.

`Events.ToEventMap` derives the payload and error types from a group or its original definitions. The `declare module` block adds those types to the shared hub. Omit it for a local map.

TypeScript merges declarations across the compilation, including type-only imports. Installing a package alone does not load its declarations. A host that loads plugins solely from configuration can include their types with a type-only import such as `import type {} from "@etsc/agent-permissions"`. Check plugin availability separately at runtime.

Use `Events.as<MemoryEvents>()` or `Events.typed<MemoryEvents>(hub)` for a narrower view of the shared hub. Both are type assertions. For private, isolated hooks create a separate hub with `Events.make<PrivateEvents>()` and keep that interface local. Declaration merging does not validate payloads at runtime or forward events to an `EventFeed`.

## Hook compatibility

`Events` shares the service key and implementation used by `@etsc/core`. Declare the ambient event table via `@etsc/event/event-map` or pass a local event table to `Events.make<MyEvents>()`. Applications using the core or legacy package can keep their existing declaration paths.
