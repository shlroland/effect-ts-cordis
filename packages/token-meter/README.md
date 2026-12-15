# TokenMeter

`@etsc/token-meter` estimates the input size of one model request. It runs without a model provider or Session.

## Measure a request

```ts
import { App } from "@etsc/core"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Effect } from "effect"

const example = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(tokenMeterPlugin())
  const meter = yield* app.registry.get(TokenMeter)
  return yield* meter.measure({ provider: "local", model: "demo", prompt: "Hello" })
}))
```

`meter.estimate(text)` returns a count for one string. `meter.measure(request)` applies the same estimator to the JSON representation of the normalized prompt and tool definitions. The prompt includes system instructions. A missing tool list counts as an empty array.

| Field       | Meaning                                                  |
| ----------- | -------------------------------------------------------- |
| `source`    | Always `"estimated"` in this version                     |
| `measured`  | Always `0` until the meter supports provider usage       |
| `estimated` | Estimated input size including message and tool overhead |
| `total`     | Equal to `estimated`                                     |

The default counts UTF-8 bytes to preserve the existing [compaction budget](../context-compaction/README.md). This heuristic can overestimate text and cannot predict provider-specific media costs. Use provider usage for billing.

## Supply an estimator

Pass `tokenMeterPlugin({ estimate })` a synchronous function from string to number. The meter rounds fractions up. Negative, nonfinite and unsafe counts, thrown exceptions and request serialization failures produce a typed `TokenMeterError`. The meter retains no request history.

When the application already loads `contextCompactionPlugin(options)` or the compaction TOML entry, that plugin supplies TokenMeter. Retrieve it from the Registry. To share an independently mounted meter, use [contextCompactionWithMeter](../context-compaction/README.md#share-a-token-meter).
