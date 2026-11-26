import type * as Instance from "../../engine/Instance.ts"
import type { Context } from "./core/types.ts"

interface Mount {
  readonly config: { value: unknown }
  readonly context: Context
  readonly schema: unknown
}

const mounts = new WeakMap<Instance.Instance, Mount>()

export const getCordisMount = (instance: Instance.Instance): Mount | undefined => mounts.get(instance)

export const registerCordisMount = (
  instance: Instance.Instance,
  config: Mount["config"],
  context: Context,
  schema: unknown
): void => {
  if (mounts.has(instance)) return
  mounts.set(instance, { config, context, schema })
  Object.defineProperty(instance, "config", {
    configurable: true,
    enumerable: true,
    get: () => config.value,
    set: (value: unknown) => {
      config.value = value
    }
  })
}

export const resolveCordisConfig = (schema: unknown, value: unknown): unknown => {
  if (typeof schema === "function") return schema(value)
  if (schema && typeof schema === "object" && "~standard" in schema) {
    const standard = schema["~standard"]
    if (standard && typeof standard === "object" && "validate" in standard && typeof standard.validate === "function") {
      const result: unknown = standard.validate(value)
      if (result && typeof result === "object" && "issues" in result && result.issues) {
        throw Object.assign(new TypeError("invalid config"), { issues: result.issues })
      }
      if (result && typeof result === "object" && "value" in result) return result.value
      throw new TypeError("expected synchronous config validation")
    }
  }
  return value
}
