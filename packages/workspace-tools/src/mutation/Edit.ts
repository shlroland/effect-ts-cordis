import { makeTool } from "@etsc/agent-runtime"
import { Schema } from "effect"
import type { FilePermission } from "../workspace/Permission.ts"
import { applyEdits, EditChange } from "./EditText.ts"
import type { MutateFile } from "./FileMutation.ts"

const EditInput = Schema.Struct({
  path: Schema.NonEmptyString,
  edits: Schema.optional(Schema.NonEmptyArray(EditChange)),
  oldText: Schema.optional(EditChange.fields.oldText),
  newText: Schema.optional(EditChange.fields.newText)
}).check(Schema.makeFilter(({ edits, oldText, newText }) => {
  if (oldText !== undefined && newText !== undefined) return true
  return (edits !== undefined && oldText === undefined && newText === undefined)
    || "Provide a non-empty edits array or both oldText and newText"
}))

export const makeEditTool = (cwd: string, mutate: MutateFile, permission: FilePermission) =>
  makeTool({
    permission,
    name: "edit",
    description:
      `Edit an existing UTF-8 file. Paths are relative to ${cwd} or absolute. Pass edits as a list of oldText/newText pairs. Each oldText must identify a unique, non-overlapping region of the original file. Use an empty newText to delete the match.`,
    inputSchema: Schema.toStandardSchemaV1(EditInput),
    run: ({ path, edits = [], oldText, newText }) =>
      mutate({
        kind: "edit",
        path,
        replace: (text) =>
          applyEdits(
            text,
            oldText !== undefined && newText !== undefined
              ? [...edits, { oldText, newText }]
              : edits,
            path
          )
      })
  })
