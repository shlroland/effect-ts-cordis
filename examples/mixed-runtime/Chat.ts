import { reportChatbotError, runChatbot } from "../chatbot/Run.ts"
import { withMixedRuntimeProfile } from "./Profile.ts"

await withMixedRuntimeProfile("dsh", runChatbot).catch(reportChatbotError)
