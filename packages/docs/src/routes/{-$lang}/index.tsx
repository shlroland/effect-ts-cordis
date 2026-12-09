import { Brand } from "@/components/brand"
import { localeOf } from "@/lib/i18n"
import { baseOptions } from "@/lib/layout.shared"
import { createFileRoute, Link, notFound } from "@tanstack/react-router"
import { HomeLayout } from "fumadocs-ui/layouts/home"

const copy = {
  en: {
    description:
      "An agent framework built for production with Effect. Compose plugins, manage service lifecycles, and integrate the Cordis ecosystem in one runtime.",
    navigation: "Explore the framework",
    docs: "Guides and runnable examples",
    api: "Service interfaces and internals",
    blog: "Architecture and engineering insights",
    baseline: "Implementation baseline"
  },
  zh: {
    description:
      "基于 Effect、面向生产环境的 Agent 框架。在统一运行时中组合插件、管理服务生命周期，并接入 Cordis 生态。",
    navigation: "探索框架",
    docs: "使用指南与运行示例",
    api: "服务接口与实现机制",
    blog: "架构设计与工程实践",
    baseline: "实现基线"
  }
}

export const Route = createFileRoute("/{-$lang}/")({
  beforeLoad: ({ params }) => {
    if (params.lang && params.lang !== "en" && params.lang !== "zh") throw notFound()
  },
  head: ({ match }) => ({
    meta: [{ name: "description", content: copy[localeOf(match.params.lang)].description }]
  }),
  component: HomePage
})

function HomePage() {
  const lang = localeOf(Route.useParams().lang)
  const text = copy[lang]

  return (
    <HomeLayout {...baseOptions(lang)}>
      <main
        lang={lang === "zh" ? "zh-CN" : "en"}
        className="etsc-hero relative isolate flex w-full flex-1 flex-col justify-center overflow-hidden"
      >
        <div className="etsc-hero-art" aria-hidden="true" />
        <div className="mx-auto w-full max-w-5xl px-6 py-24 md:py-36">
          <p className="mb-5 text-sm font-medium tracking-widest text-fd-muted-foreground">EFFECT · CORDIS · DSH</p>
          <h1 className="text-4xl font-semibold tracking-tight sm:text-6xl">
            <Brand />
          </h1>
          <p className="mt-6 max-w-2xl text-lg leading-8 text-fd-muted-foreground">
            {text.description}
          </p>
          <nav aria-label={text.navigation} className="mt-12 grid gap-4 sm:grid-cols-3">
            <Entry title="Docs" description={text.docs} slug="" />
            <Entry title="API" description={text.api} slug="registry" />
            <Entry title="Blog" description={text.blog} slug="why" />
          </nav>
          <p className="mt-12 text-xs text-fd-muted-foreground">
            {text.baseline}{" "}
            <a
              className="font-mono underline underline-offset-4 hover:text-fd-foreground"
              href="https://github.com/shlroland/effect-ts-cordis/tree/4c0fe62653029d6da4e3fb08d28017cab95742dd"
              title="4c0fe62653029d6da4e3fb08d28017cab95742dd"
            >
              4c0fe62
            </a>
          </p>
        </div>
      </main>
    </HomeLayout>
  )
}

function Entry({ title, description, slug }: { title: string; description: string; slug: string }) {
  const lang = localeOf(Route.useParams().lang)
  return (
    <Link
      to="/{-$lang}/docs/$"
      params={{ lang: lang === "en" ? undefined : lang, _splat: slug }}
      className="group rounded-xl border border-fd-border bg-fd-card p-6 transition-colors hover:border-fd-primary hover:bg-fd-accent focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-fd-primary"
    >
      <span className="flex items-center justify-between text-xl font-semibold">
        {title}
        <span aria-hidden="true" className="text-fd-muted-foreground group-hover:text-fd-primary">↗</span>
      </span>
      <span className="mt-3 block text-sm text-fd-muted-foreground">{description}</span>
    </Link>
  )
}
