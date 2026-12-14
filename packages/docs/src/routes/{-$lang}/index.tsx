import { Brand } from "@/components/brand"
import { buildInfo } from "@/lib/build-info"
import { localeOf } from "@/lib/i18n"
import { baseOptions } from "@/lib/layout.shared"
import { createFileRoute, Link, notFound } from "@tanstack/react-router"
import { HomeLayout } from "fumadocs-ui/layouts/home"

const copy = {
  en: {
    description:
      "A composable, Cordis-like agent framework built on Effect. Compose plugins, manage service lifecycles, and integrate the Cordis ecosystem in one runtime.",
    navigation: "Explore the framework",
    docs: "Guides and runnable examples",
    api: "Service methods, options, and errors",
    blog: "Building ETSC with Effect and Cordis",
    baseline: "Build commit"
  },
  zh: {
    description:
      "基于 Effect、类 Cordis 的可组合 Agent 框架。在统一运行时中组合插件、管理服务生命周期，并接入 Cordis 生态。",
    navigation: "探索框架",
    docs: "使用指南与运行示例",
    api: "服务方法、参数与错误",
    blog: "从零实现 ETSC 的设计与取舍",
    baseline: "构建版本"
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
            <Entry title="API" description={text.api} slug="api" />
            <Entry title="Blog" description={text.blog} slug="blog" />
          </nav>
          <p className="mt-12 text-xs text-fd-muted-foreground">
            {text.baseline}{" "}
            <a
              className="font-mono underline underline-offset-4 hover:text-fd-foreground"
              href={buildInfo.sourceUrl}
              title={buildInfo.commitSha}
            >
              {buildInfo.shortCommitSha}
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
