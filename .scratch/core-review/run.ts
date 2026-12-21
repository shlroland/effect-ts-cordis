import { differences } from "./check.ts"
await import("./Instance.ts")
await import("./Registry.ts")
await import("./Bridge.ts")
await import("./Replace.ts")
await import("./Disposal.ts")
await import("./Launch.ts")
await import("./Types.ts")
console.log("DIFF", differences.length, differences.join(" "))
