import { useMDXComponents } from "@/components/mdx"
import { localeOf } from "@/lib/i18n"
import { baseOptions } from "@/lib/layout.shared"
import { docsClient, source } from "@/lib/source"
import { createFileRoute, notFound, redirect } from "@tanstack/react-router"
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
    const oldPath = slugs.join("/")
    if (oldPath === "why" || oldPath === "architecture" || oldPath === "registry") {
      throw redirect({
        to: "/{-$lang}/docs/$",
        params: { lang: params.lang, _splat: oldPath === "registry" ? "api/registry" : `blog/${oldPath}` },
        replace: true
      })
    }
    const data = await serverLoader({ data: { slugs, lang: localeOf(params.lang) } })
    await docsClient.getPage(data.path)?.preload()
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

function Content() {
  const { path, title, description } = Route.useLoaderData()
  const page = docsClient.getPage(path)
  if (!page) throw new Error(`unknown page: ${path}`)

  const { toc } = use(page.load())
  const MDX = page.body

  return (
    <DocsPage toc={toc}>
      <DocsTitle>{title}</DocsTitle>
      <DocsDescription>{description}</DocsDescription>
      <DocsBody>
        <MDX components={useMDXComponents()} />
      </DocsBody>
    </DocsPage>
  )
}

function Page() {
  const lang = localeOf(Route.useParams().lang)
  const data = useFumadocsLoader(Route.useLoaderData())

  return (
    <DocsLayout
      {...baseOptions(lang)}
      links={[]}
      tree={data.pageTree}
      tabMode="top"
    >
      <Suspense>
        <Content />
      </Suspense>
    </DocsLayout>
  )
}
