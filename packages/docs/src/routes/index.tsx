import { baseOptions } from "@/lib/layout.shared"
import { createFileRoute, Link } from "@tanstack/react-router"
import { buttonVariants } from "fumadocs-ui/components/ui/button"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover"
import { HomeLayout } from "fumadocs-ui/layouts/home"
import { ThemeSwitch } from "fumadocs-ui/layouts/shared/slots/theme-switch"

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

export const Route = createFileRoute("/")({
  validateSearch: (search: Record<string, unknown>): { lang?: "en" | "zh" } => ({
    lang: search.lang === "zh" ? "zh" : "en"
  }),
  head: ({ match }) => ({
    meta: [{ name: "description", content: copy[match.search.lang ?? "en"].description }]
  }),
  component: HomePage
})

function HomePage() {
  const { lang = "en" } = Route.useSearch()
  const text = copy[lang]

  return (
    <HomeLayout {...baseOptions()} slots={{ themeSwitch: HeaderControls }}>
      <main
        lang={lang === "zh" ? "zh-CN" : "en"}
        className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-24 md:py-36"
      >
        <p className="mb-5 text-sm font-medium tracking-widest text-fd-muted-foreground">EFFECT · CORDIS · DSH</p>
        <h1 className="text-4xl font-semibold tracking-tight sm:text-6xl">effect-ts-cordis</h1>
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
      </main>
    </HomeLayout>
  )
}

function HeaderControls() {
  const { lang = "en" } = Route.useSearch()

  return (
    <div className="flex items-center gap-2">
      <ThemeSwitch />
      <Popover>
        <PopoverTrigger
          aria-label={lang === "zh" ? "选择语言" : "Choose a language"}
          title={lang === "zh" ? "选择语言" : "Choose a language"}
          className={buttonVariants({
            variant: "ghost",
            size: "icon",
            className: "rounded-full data-[state=open]:bg-fd-accent"
          })}
        >
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18M12 3a18 18 0 0 1 0 18 18 18 0 0 1 0-18Z" />
          </svg>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="flex w-40 flex-col gap-1 p-1.5"
          aria-label={lang === "zh" ? "语言" : "Language"}
        >
          <p className="px-2 py-1 text-xs text-fd-muted-foreground">
            {lang === "zh" ? "选择语言" : "Choose a language"}
          </p>
          {([
            { value: "en", label: "English" },
            { value: "zh", label: "中文" }
          ] satisfies Array<{ value: "en" | "zh"; label: string }>).map((locale) => (
            <PopoverClose key={locale.value} asChild>
              <Link
                to="/"
                search={{ lang: locale.value }}
                lang={locale.value === "zh" ? "zh-CN" : "en"}
                resetScroll={false}
                aria-current={lang === locale.value ? "true" : undefined}
                className={`flex items-center justify-between rounded-md px-2 py-2 text-sm transition-colors focus-visible:outline-2 ${
                  lang === locale.value
                    ? "bg-fd-primary/10 text-fd-primary"
                    : "text-fd-muted-foreground hover:bg-fd-accent hover:text-fd-accent-foreground"
                }`}
              >
                {locale.label}
                {lang === locale.value && <span aria-hidden="true">✓</span>}
              </Link>
            </PopoverClose>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

function Entry({ title, description, slug }: { title: string; description: string; slug: string }) {
  return (
    <Link
      to="/docs/$"
      params={{ _splat: slug }}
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
