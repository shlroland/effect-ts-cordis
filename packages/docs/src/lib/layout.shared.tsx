import { uiTranslations } from "fumadocs-ui/i18n"
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared"
import { Brand } from "../components/brand.tsx"
import { i18n } from "./i18n.ts"

export function baseOptions(locale: string = i18n.defaultLanguage): BaseLayoutProps {
  const prefix = locale === i18n.defaultLanguage ? "" : `/${locale}`
  return {
    nav: {
      title: <Brand />,
      url: locale === "en" ? "/" : `/${locale}`
    },
    links: [
      { text: "Docs", url: `${prefix}/docs` },
      { text: "API", url: `${prefix}/docs/registry` },
      { text: "Blog", url: `${prefix}/docs/why` }
    ],
    githubUrl: "https://github.com/shlroland/effect-ts-cordis"
  }
}

export const translations = i18n.translations().extend(uiTranslations()).add({
  en: { displayName: "English" },
  zh: {
    displayName: "中文",
    "Choose a language(language switcher)": "选择语言",
    "Search(search trigger)": "搜索文档",
    "Search(search dialog)": "搜索文档",
    "Open Search(search trigger)(aria-label)": "打开搜索",
    "Close Search(search dialog)(aria-label)": "关闭搜索",
    "No results found(search dialog)": "没有找到结果",
    "Search failed(search dialog)": "搜索失败",
    "On this page(table of contents)": "本页内容",
    "No Headings(table of contents)": "暂无标题",
    "Table of Contents(inline table of contents)": "目录",
    "Next Page(pagination)": "下一页",
    "Previous Page(pagination)": "上一页",
    "Toggle Theme(theme switcher)(aria-label)": "切换主题",
    "Light(theme switcher)(aria-label)": "浅色",
    "Dark(theme switcher)(aria-label)": "深色",
    "System(theme switcher)(aria-label)": "跟随系统",
    "Toggle Menu(home layout header)(aria-label)": "切换菜单",
    "Open Sidebar(sidebar)(aria-label)": "打开侧栏",
    "Close Sidebar(sidebar)(aria-label)": "关闭侧栏",
    "Close Sidebar(aria-label)": "关闭侧栏",
    "Collapse Sidebar(sidebar)(aria-label)": "折叠侧栏",
    "Hide Sidebar(sidebar)": "隐藏侧栏",
    "Show Sidebar(sidebar)": "显示侧栏",
    "Copy Text(code block)(aria-label)": "复制代码",
    "Copied Text(code block)(aria-label)": "已复制",
    "Copy Anchor Link(heading anchor)(aria-label)": "复制标题链接",
    "Copied Anchor Link(heading anchor)(aria-label)": "已复制标题链接",
    "Skip to Content(skip link)": "跳转正文"
  }
})
