export type Request = (url: string, init: RequestInit) => Promise<Response>

export const https = (value: string) => {
  const url = URL.parse(value)
  return url?.protocol === "https:" && !url.username && !url.password ? url : undefined
}

export async function read(response: Response, limit: number) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!response.ok || response.redirected || !(type.startsWith("text/") || type === "application/json")) {
    await response.body?.cancel()
    throw new Error("Expected successful text response")
  }
  const reader = response.body?.getReader()
  if (!reader) return { type, text: "", truncated: false }
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let text = ""
  let remaining = limit
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return { type, text: text + decoder.decode(), truncated: false }
      text += decoder.decode(chunk.value.subarray(0, remaining), { stream: true })
      remaining -= chunk.value.byteLength
      if (remaining < 0) return { type, text, truncated: true }
    }
  } finally {
    await reader.cancel()
  }
}
