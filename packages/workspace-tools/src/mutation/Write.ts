import { makeTool } from "@etsc/agent-runtime"
import { Schema } from "effect"
import type { FilePermission } from "../workspace/Permission.ts"
import type { MutateFile } from "./FileMutation.ts"

const WriteInput = Schema.Struct({
  path: Schema.NonEmptyString,
  content: Schema.String
})

export const makeWriteTool = (cwd: string, mutate: MutateFile, permission: FilePermission) =>
  makeTool({
    permission,
    name: "write",
    description:
      `Create or completely replace a UTF-8 file. Paths are relative to ${cwd} or absolute. Creates missing parent directories.`,
    inputSchema: Schema.toStandardSchemaV1(WriteInput),
    run: ({ path, content }) => mutate({ kind: "write", path, content })
  })
