import { isDeepStrictEqual } from "node:util"
export const differences: string[] = []
export const check = (id: string, expected: unknown, actual: unknown): void => {
  if (isDeepStrictEqual(expected, actual)) {
    console.log(id, "OK")
  } else {
    differences.push(id)
    console.log(id, "DIFF", JSON.stringify({ expected, actual }))
  }
}
