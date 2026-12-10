import { defineI18n } from "fumadocs-core/i18n"

export const i18n = defineI18n({
  defaultLanguage: "en",
  languages: ["en", "zh"],
  hideLocale: "default-locale"
})

export function localeOf(lang?: string): "en" | "zh" {
  return lang === "zh" ? "zh" : "en"
}
