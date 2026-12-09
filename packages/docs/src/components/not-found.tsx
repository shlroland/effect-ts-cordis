import { localeOf } from "@/lib/i18n"
import { baseOptions } from "@/lib/layout.shared"
import { Link, useParams } from "@tanstack/react-router"
import { HomeLayout } from "fumadocs-ui/layouts/home"

export function NotFound() {
  const lang = localeOf(useParams({ strict: false }).lang)
  return (
    <HomeLayout {...baseOptions(lang)}>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
        <h1 className="text-6xl font-bold text-fd-muted-foreground">404</h1>
        <h2 className="text-2xl font-semibold">{lang === "zh" ? "页面不存在" : "Page not found"}</h2>
        <p className="max-w-md text-fd-muted-foreground">
          {lang === "zh" ? "这个地址没有对应的文档。" : "There is no documentation at this address."}
        </p>
        <Link
          to="/{-$lang}/docs/$"
          params={{ lang: lang === "zh" ? "zh" : undefined, _splat: "" }}
          className="mt-4 rounded-lg bg-fd-primary px-4 py-2 text-sm font-medium text-fd-primary-foreground"
        >
          {lang === "zh" ? "返回文档" : "Back to docs"}
        </Link>
      </div>
    </HomeLayout>
  )
}
