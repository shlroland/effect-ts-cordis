import type { Effect } from "effect"
import type { ToolError } from "./Tools.ts"

export interface ToolPermission<A> {
  readonly action: string
  /** Fails when the resource backing the call is withdrawn. */
  readonly unavailable?: Effect.Effect<never, ToolError>
  readonly resolve: (input: A) => Effect.Effect<{
    readonly resource: string
    readonly cwd?: string
    readonly bindingId?: string
    readonly additional?: ReadonlyArray<PermissionTarget>
  }, ToolError>
}

export interface PermissionTarget {
  readonly action: string
  readonly resource: string
  readonly cwd?: string
  readonly bindingId?: string
}

export interface PermissionRequest {
  readonly tool: string
  readonly sessionId?: string
  readonly turnId?: string
  readonly step?: number
  readonly callId?: string
  readonly targets: readonly [PermissionTarget, ...Array<PermissionTarget>]
  /** Calls without a session or declared targets cannot receive reusable grants. */
  readonly onceOnly?: boolean
}

export interface PermissionPolicy {
  readonly visible: (action: string, resource?: string) => boolean
  readonly authorize: (request: PermissionRequest) => Effect.Effect<void, ToolError>
}

export function permissionTargetKey(targets: PermissionRequest["targets"]) {
  return JSON.stringify(
    targets.map(({ action, resource, cwd, bindingId }) =>
      bindingId === undefined ? [action, resource, cwd] : [action, resource, cwd, bindingId]
    )
  )
}
