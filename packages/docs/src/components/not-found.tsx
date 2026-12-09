import { baseOptions } from "@/lib/layout.shared"
import { Link } from "@tanstack/react-router"
import { HomeLayout } from "fumadocs-ui/layouts/home"

export function NotFound() {
  return (
    <HomeLayout {...baseOptions()}>
      <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
        <h1 className="text-6xl font-bold text-fd-muted-foreground">404</h1>
        <h2 className="text-2xl font-semibold">页面不存在</h2>
        <p className="max-w-md text-fd-muted-foreground">这个地址没有对应的文档。</p>
        <Link
          to="/docs/$"
          params={{ _splat: "" }}
          className="mt-4 rounded-lg bg-fd-primary px-4 py-2 text-sm font-medium text-fd-primary-foreground"
        >
          返回文档
        </Link>
      </div>
    </HomeLayout>
  )
}
