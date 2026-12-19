import { makeRequirements } from "@etsc/bun-plugin/build"
import { plugin } from "bun"

plugin(makeRequirements(import.meta.dir))
