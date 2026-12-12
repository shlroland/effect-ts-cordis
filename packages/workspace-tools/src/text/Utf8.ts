/** Preserve a leading BOM and reject malformed UTF-8. Create one decoder per stream. */
export function makeStrictUtf8Decoder(): TextDecoder {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
}
