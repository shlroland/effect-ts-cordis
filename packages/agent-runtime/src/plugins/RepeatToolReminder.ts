import { type RepeatToolReminderOptions, repeatToolReminderPlugin } from "../RepeatToolReminder.ts"

export const plugin = (entry?: { readonly config?: RepeatToolReminderOptions }) =>
  repeatToolReminderPlugin(entry?.config)
