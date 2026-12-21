import { loader } from "fumadocs-core/source"
import { defineDocs } from "fumadocs-mdx/macro"
import { i18n } from "./i18n.ts"

export const docs = defineDocs({
  dir: "content/docs"
})

export const docsClient = docs.client()

export const source = loader({
  i18n,
  source: docs.toFumadocsSource(),
  baseUrl: "/docs"
})
