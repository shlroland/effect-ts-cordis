import { systemPromptPlugin } from "../SystemPrompt.ts"

export {
  type PromptContext,
  type PromptSection,
  type RenderedPrompt,
  SystemPrompt,
  SystemPromptError
} from "../SystemPrompt.ts"

export const plugin = (entry?: { readonly config?: unknown }) => systemPromptPlugin(entry?.config)
