import { localeOf } from "@/lib/i18n"
import { translations } from "@/lib/layout.shared"
import appCss from "@/styles/app.css?url"
import { createRootRoute, HeadContent, Outlet, Scripts, useParams } from "@tanstack/react-router"
import { i18nProvider } from "fumadocs-ui/i18n"
import { RootProvider } from "fumadocs-ui/provider/tanstack"
import type { ReactNode } from "react"

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "ETSC" },
      {
        name: "description",
        content: "An agent framework built for production with Effect, plugin composition, and Cordis integration."
      }
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/png", href: "/brand/etsc-logo-light.png", media: "(prefers-color-scheme: light)" },
      { rel: "icon", type: "image/png", href: "/brand/etsc-logo-dark.png", media: "(prefers-color-scheme: dark)" }
    ]
  }),
  component: RootComponent
})

function RootComponent() {
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  )
}

function RootDocument({ children }: { children: ReactNode }) {
  const params = useParams({ strict: false })
  const lang = localeOf(params.lang)
  return (
    <html lang={lang === "zh" ? "zh-CN" : "en"} suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="flex min-h-screen flex-col">
        <RootProvider i18n={i18nProvider(translations, lang)}>{children}</RootProvider>
        <Scripts />
      </body>
    </html>
  )
}
