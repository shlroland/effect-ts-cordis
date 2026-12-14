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
- Publication never waits for a reader. If a buffer fills, the next publication removes that subscriber, discards its backlog and fails its stream with `EventFeed.OverflowError`. Reconnect and refresh application state to recover. Events are passed by reference, so treat their payloads as immutable.
- Closing a subscriber scope discards that subscription's buffer. Closing the feed or its owner scope lets remaining subscribers drain accepted events. Publishing after closure has no effect and new subscriptions end immediately.
- Use `EventFeed.Publisher<A>` and `EventFeed.Subscriber<A>` to narrow the types exposed to callers.

## Hook compatibility

`Events` shares the service key and implementation used by `@etsc/core`. Declare the ambient event table via `@etsc/event/event-map` or pass a local event table to `Events.make<MyEvents>()`. Applications using the core or legacy package can keep their existing declaration paths.
