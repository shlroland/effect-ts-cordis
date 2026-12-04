import { test } from "bun:test"
import { verifyDshRuntime } from "../../examples/mixed-runtime/Dsh.ts"

test("published DSH core plugins run a tool turn and shut down under ETSC boot", verifyDshRuntime)
