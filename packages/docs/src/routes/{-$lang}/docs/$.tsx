import { useMDXComponents } from "@/components/mdx"
import { localeOf } from "@/lib/i18n"
import { baseOptions } from "@/lib/layout.shared"
import { docs, source } from "@/lib/source"
import { createFileRoute, notFound } from "@tanstack/react-router"
import { createServerFn } from "@tanstack/react-start"
import { useFumadocsLoader } from "fumadocs-core/source/client"
import { DocsLayout } from "fumadocs-ui/layouts/docs"
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page"
import { Suspense, use } from "react"

export const Route = createFileRoute("/{-$lang}/docs/$")({
  component: Page,
  beforeLoad: ({ params }) => {
    if (params.lang && params.lang !== "en" && params.lang !== "zh") throw notFound()
  },
  loader: async ({ params }) => {
    const slugs = params._splat?.split("/").filter(Boolean) ?? []
    const data = await serverLoader({ data: { slugs, lang: localeOf(params.lang) } })
    await docs.getPage(data.path)?.preload()
    return data
  },
  head: ({ loaderData }) => ({
    meta: loaderData
      ? [
        { title: `${loaderData.title} | ETSC` },
        { name: "description", content: loaderData.description ?? "" }
      ]
      : []
  })
})

const serverLoader = createServerFn({
  method: "GET"
})
  .validator((data: { slugs: Array<string>; lang: "en" | "zh" }) => data)
  .handler(async ({ data: { slugs, lang } }) => {
    const page = source.getPage(slugs, lang)
    if (!page) throw notFound()

    return {
      path: page.path,
      title: page.data.title,
      description: page.data.description,
      pageTree: await source.serializePageTree(source.getPageTree(lang))
    }
  })

function Content({ path }: { path: string }) {
  const page = docs.getPage(path)
  if (!page) throw new Error(`unknown page: ${path}`)

  const { toc } = use(page.load())
  const MDX = page.body

  return (
    <DocsPage toc={toc}>
      <DocsTitle>{page.title}</DocsTitle>
      <DocsDescription>{page.description}</DocsDescription>
      <DocsBody>
        <MDX components={useMDXComponents()} />
      </DocsBody>
    </DocsPage>
  )
}

function Page() {
  const lang = localeOf(Route.useParams().lang)
  const data = useFumadocsLoader(Route.useLoaderData())
  const prefix = lang === "en" ? "" : `/${lang}`

  return (
    <DocsLayout
      {...baseOptions(lang)}
      links={[]}
      tree={data.pageTree}
      tabMode="auto"
      tabs={[
        { title: "Docs", url: `${prefix}/docs` },
        { title: "API", url: `${prefix}/docs/registry` },
        { title: "Blog", url: `${prefix}/docs/why` }
      ]}
    >
      <Suspense>
        <Content path={data.path} />
      </Suspense>
    </DocsLayout>
  )
}
