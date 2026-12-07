import { Schema } from "effect"
import type { SessionEvent, SessionRecord } from "./Session.ts"

const MessageText = Schema.Struct({ content: Schema.Array(Schema.Json) })
const AssistantText = Schema.Struct({ message: MessageText })
const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })

function textFrom(message: typeof MessageText.Type): string {
  return message.content.flatMap((block) => {
    const text = Schema.decodeUnknownOption(TextBlock)(block)
    return text._tag === "Some" ? [text.value.text] : []
  }).join("")
}

export function readMessageRecord(record: SessionRecord): SessionEvent | undefined {
  switch (record.type) {
    case "user/message":
      return { kind: "user", text: textFrom(Schema.decodeUnknownSync(MessageText)(record.data)) }
    case "assistant/message":
      return { kind: "assistant", text: textFrom(Schema.decodeUnknownSync(AssistantText)(record.data).message) }
  }
}
