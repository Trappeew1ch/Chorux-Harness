import { createContext, useContext, useMemo, type ReactNode } from "react";
import { localePath } from "./locale";
import { STRINGS, type Lang } from "./strings";

interface I18n {
  lang: Lang;
  t: (typeof STRINGS)["en"];
  ru: boolean;
  /** Builds a lang-prefixed path: "/docs" -> "/ru/docs". */
  href: (path: string) => string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const value = useMemo<I18n>(() => {
    return {
      lang,
      t: STRINGS[lang],
      ru: lang === "ru",
      href: (path: string) => localePath(lang, path),
    };
  }, [lang]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useI18n must be used inside I18nProvider");
  return ctx;
}
