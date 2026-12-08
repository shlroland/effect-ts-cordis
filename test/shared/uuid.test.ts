import * as Uuid from "@etsc/shared/Uuid"
import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"

test("the default UUID service generates fresh UUID v4 values on each execution", async () => {
  await Effect.runPromise(Effect.gen(function*() {
    const first = yield* Uuid.v4
    const second = yield* Uuid.v4
    expect(Schema.is(Schema.String.check(Schema.isUUID()))(first)).toBe(true)
    expect(Schema.is(Schema.String.check(Schema.isUUID()))(second)).toBe(true)
    expect(first.charAt(14)).toBe("4")
    expect(second.charAt(14)).toBe("4")
    expect(first).not.toBe(second)
  }))
})
