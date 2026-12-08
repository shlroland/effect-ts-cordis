# Shared services

This package owns infrastructure helpers shared across ETSC packages. It depends on Effect and does not import domain packages.

## UUID generation

`Uuid.v4` is an Effect that generates a new UUID v4 on each execution. Its default service delegates to Effect's `SecureRandom` with the Web Crypto layer. Applications do not need to install another plugin.

```ts
import * as Uuid from "@etsc/shared/Uuid"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const id = yield* Uuid.v4
  return id
})
```

Tests can replace the service for the effect being exercised.

```ts
const deterministic = program.pipe(
  Effect.provideService(Uuid.Uuid, {
    v4: Effect.succeed("00000000-0000-4000-8000-000000000001")
  })
)
```

Use a sequence of valid UUIDs when a test creates multiple records with distinct identities. `SessionId`, `TurnId` and other domain brands remain in their owning packages; wrap the generated string at that boundary.
