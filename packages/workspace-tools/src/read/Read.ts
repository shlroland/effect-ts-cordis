import { makeTool, ToolError } from "@etsc/agent-runtime"
import { Effect, Schema } from "effect"
import type { FilePermission } from "../workspace/Permission.ts"
import type { FileReader } from "./FileReader.ts"

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const ReadInput = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  offset: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt)
})

export const makeReadTool = (reader: typeof FileReader.Service, permission: FilePermission) =>
  makeTool({
    permission,
    name: "read",
    description:
      `Read a UTF-8 text file. Paths are relative to ${reader.cwd} or absolute. offset is a 1-based line number. Returns at most ${reader.maxLines} lines and ${reader.maxBytes} UTF-8 bytes; use continuation.offset to continue.`,
    inputSchema: Schema.toStandardSchemaV1(ReadInput),
    parallelSafe: true,
    run: (input) => reader.read(input).pipe(Effect.mapError((error) => new ToolError({ message: error.message })))
  })
