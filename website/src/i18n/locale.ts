import type { Lang } from "./strings";

export const LANGUAGE_KEY = "chorux.language";
export const HTML_LANGUAGE: Record<Lang, string> = { en: "en", ru: "ru", zh: "zh-CN" };

export function supportedLanguage(value: string | null | undefined): Lang | undefined {
  const primary = value?.toLowerCase().replace(/^lang_/, "").split(/[-_]/)[0];
  if (primary === "ru" || primary === "zh" || primary === "en") return primary;
}

export function pathLanguage(path: string): Lang | undefined {
  return supportedLanguage(path.match(/^\/(en|ru|zh)(?:\/|$)/)?.[1]);
}

export function stripLang(path: string): string {
  return path.replace(/^\/(en|ru|zh)(?=\/|$)/, "") || "/";
}

export function localePath(language: Lang, path: string): string {
  const [, bare, suffix] = /^(\/[^?#]*)(.*)$/.exec(path) ?? ["", "/", ""];
  const directory = bare.endsWith("/") ? bare : `${bare}/`;
  return `/${language}${directory}${suffix}`;
}

function searchLanguage(referrer: string): Lang | undefined {
  try {
    const { hostname, searchParams } = new URL(referrer);
    const isSearch = /^(?:www\.)?(?:google\.[a-z.]+|bing\.com|ya\.ru|yandex\.[a-z.]+|baidu\.com|duckduckgo\.com)$/i.test(hostname);
    if (!isSearch) return;
    for (const name of ["hl", "lr", "lang", "language"]) {
      const language = supportedLanguage(searchParams.get(name));
      if (language) return language;
    }
    const query = searchParams.get("q") ?? searchParams.get("text") ?? searchParams.get("wd") ?? "";
    if (/\p{Script=Han}/u.test(query)) return "zh";
    if (/\p{Script=Cyrillic}/u.test(query)) return "ru";
    if (hostname.endsWith(".ru") || hostname === "ya.ru") return "ru";
    if (hostname.endsWith(".cn") || hostname.endsWith("baidu.com")) return "zh";
  } catch {
    // A referrer is optional.
  }
}

export function landingLanguage(search: string, referrer: string, choice: string | null, languages: readonly string[]): Lang {
  return supportedLanguage(new URLSearchParams(search).get("lang"))
    ?? supportedLanguage(choice)
    ?? searchLanguage(referrer)
    ?? languages.map(supportedLanguage).find((language) => language !== undefined)
    ?? "en";
}
