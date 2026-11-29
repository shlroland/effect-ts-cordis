import { BunFileSystem, BunPath } from "@effect/platform-bun"
import { Layer } from "effect"

/** FileSystem and Path from the Bun platform. The loader runs under Bun, so this is the layer tests provide. */
export const layer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer)
