import { BunChildProcessSpawner, BunFileSystem, BunPath } from "@effect/platform-bun"
import { Layer } from "effect"

/** Bun platform services for profile plugins. */
export const layer = BunChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(BunFileSystem.layer, BunPath.layer))
)
