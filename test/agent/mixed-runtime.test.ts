import { test } from "bun:test"
import { verifyMixedRuntime } from "../../examples/mixed-runtime/Run.ts"

test("TOML mounts DSH and Effect plugins over shared tools and sessions", () => verifyMixedRuntime("toml"))
test("DSH YAML and its profile patch mount plugins over shared tools and sessions", () => verifyMixedRuntime("dsh"))
