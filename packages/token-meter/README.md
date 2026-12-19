# TokenMeter

`@etsc/token-meter` estimates the input size of one model request. It runs without a model provider or Session.

## Measure a request

```ts
import { Model } from "@etsc/agent-runtime"
import { App } from "@etsc/core"
import { TokenMeter, tokenMeterPlugin } from "@etsc/token-meter"
import { Effect } from "effect"

const example = Effect.scoped(Effect.gen(function*() {
  const app = yield* App.launch(tokenMeterPlugin())
  const meter = yield* app.registry.get(TokenMeter)
  const model = Model.make({ providerId: "local", id: "demo" })
  return yield* meter.measure({ model, prompt: "Hello" })
}))
```

`meter.estimate(text)` returns a count for one string. `meter.measure(request)` applies the same estimator to a text projection of the normalized prompt and tool definitions. Both built-in and custom estimators receive raw message text, role labels and separators, tool names, call IDs, JSON arguments and results, and tool definitions. String results stay unescaped. A tool’s modelOutput replaces its raw result. Internal Effect markers and provider options stay out of this estimate. The provider still receives the original request.

Pass `meter.measure(request, { segmentId, usage })` to reuse the previous assistant's `usage`. Supply the **current** history segment ID from the native Session. The meter checks it against the recorded segment and verifies the provider, model, reasoning effort, tool definitions and normalized input prefix. Missing or invalid input totals, changed instructions, rewritten messages and failed checks fall back to full estimation.

| Field       | Full estimate | Matching prefix                                        |
| ----------- | ------------- | ------------------------------------------------------ |
| `source`    | `"estimated"` | `"hybrid"`                                             |
| `measured`  | 0             | Previous reported input total, including cached tokens |
| `estimated` | Whole request | Additional visible messages and separators             |
| `total`     | `estimated`   | `measured + estimated`                                 |

The previous output total may include reasoning omitted from the next prompt. The meter counts the replayed assistant message and tool results as part of the new input. It never adds the previous output total.

The default divides UTF-8 bytes by four and rounds up. This estimate may be low for logs and multilingual input. It cannot predict provider-specific media costs. Use provider usage for billing.

`meter.unit` describes the local estimator. The default is `"tokens"`. Hybrid measurement is available in token mode. Byte meters estimate the complete request in bytes, even when provider Usage matches the current prefix. Provider Usage remains available in Session records.

## Supply an estimator

Pass `tokenMeterPlugin({ estimate })` a synchronous function from string to number. A custom estimator defaults to `"tokens"`. Pass `unit: "bytes"` with a custom byte counter. Setting a unit alone does not change the built-in UTF-8 estimator. The meter rounds fractions up. Negative, nonfinite and unsafe counts, thrown exceptions and request serialization failures produce a typed `TokenMeterError`. The meter retains no request history.

When the application already loads `contextCompactionPlugin(options)` or the compaction TOML entry, that plugin supplies TokenMeter. Retrieve it from the Registry. To share an independently mounted meter, use [contextCompactionWithMeter](../context-compaction/README.md#share-a-token-meter).

## Inspect the input

Call `meter.breakdown(request, baseline)` on demand. Use `measurement.total` for the budget. The returned `measurement` uses the same rules as `measure`. The remaining fields describe a separate local estimate of the entire input.

- `fullEstimate` counts the whole projected request.
- `items` lists estimated costs for system content, tool definitions, user and assistant parts, tool calls, tool results, other parts and role and separator overhead. Message and part indexes are zero-based. A tool call ID may recur in a later message.
- `coverage` on each item is `prefix` or `added` when the meter reuses a reported input total. Otherwise it is `estimated`. Individual costs are always local estimates.
- `difference` is the full estimate minus the sum of the items. Rounding up individual fragments may yield a larger sum than rounding the whole input.

The report omits message bodies, arguments and results. Ordinary budget checks skip this analysis.

Inside an AgentLoop hook, use `meter.breakdown(step.request, step.previousUsage, step.sources)` for finer attribution. System items can include a section name. A user message can contain separate `user`, `summary` and `context` items. Context items carry the registered provider name, such as `workspace-instructions`, `skill-catalog` or `skills`. After a request refresh, read all three fields again. Without matching source information, analysis falls back to the message and part types.

Run `bun examples/context-usage/Run.ts` to compare 128-byte and 18-KiB tool outputs with a local model stub. The [example](../../examples/context-usage/Run.ts) observes proposed requests before budget checks in the control run and the resulting model inputs after pruning in the enabled run.
