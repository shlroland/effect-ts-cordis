import type { TokenMeasurement } from "./TokenMeter.ts"

interface Position {
  readonly messageIndex: number
  readonly partIndex: number
}

export type Source =
  | { readonly kind: "overhead" }
  | { readonly kind: "system"; readonly messageIndex: number; readonly section?: string }
  | { readonly kind: "tool-definition"; readonly name: string }
  | (Position & { readonly kind: "user" | "assistant" | "summary" | "other" })
  | (Position & { readonly kind: "context"; readonly source: string })
  | (Position & { readonly kind: "tool-call" | "tool-result"; readonly name: string; readonly callId: string })

export type UsageItem = Source & {
  readonly coverage: "prefix" | "added" | "estimated"
  readonly estimated: number
}

export interface TokenBreakdown {
  readonly measurement: TokenMeasurement
  readonly fullEstimate: number
  readonly items: ReadonlyArray<UsageItem>
  /** Whole-request estimate minus the sum of separately estimated items. */
  readonly difference: number
}
