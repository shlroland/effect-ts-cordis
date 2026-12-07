import { test } from "bun:test"
import { verifyDshRuntime } from "../../examples/mixed-runtime/Dsh.ts"

test("published DSH core plugins run a tool turn and continue from an ETSC session fork", verifyDshRuntime)
