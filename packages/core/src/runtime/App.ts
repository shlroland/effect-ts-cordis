/**
 * Native app bootstrap sugar (not Cordis).
 *
 * ```ts
 * const { root, registry } = yield* App.launch(AppLive, { name: "demo" })
 * ```
 */
export * from "./internal/launch.ts"
