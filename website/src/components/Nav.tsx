import { NavLink, Link, useLocation } from "react-router-dom";
import { useEffect, useState } from "react";
import { ArrowUpRight, Github, Menu, Star, X } from "lucide-react";
import { Mark } from "./Mark";
import { useStarCount } from "./useStars";
import { NAV, SITE } from "../data/site";
import { useI18n } from "../i18n/I18n";
import { HTML_LANGUAGE, LANGUAGE_KEY, localePath, stripLang } from "../i18n/locale";
import { LANGS, type Lang } from "../i18n/strings";

const LABELS = {
  en: { navigation: "Main navigation", language: "Page language", open: "Open menu", close: "Close menu" },
  ru: { navigation: "Основная навигация", language: "Язык страницы", open: "Открыть меню", close: "Закрыть меню" },
  zh: { navigation: "主导航", language: "页面语言", open: "打开菜单", close: "关闭菜单" },
};

export function Nav() {
  const stars = useStarCount(SITE.repo);
  const [open, setOpen] = useState(false);
  const { pathname, search, hash } = useLocation();
  const { t, lang, href } = useI18n();
  const labels = LABELS[lang];
  const count = "count" in stars ? stars.count : undefined;
  const starTitle = stars.kind === "cached" ? t.stars.cached : count === undefined ? t.stars.unavailable : t.stars.label;
  const params = new URLSearchParams(search);
  params.delete("lang");
  const query = params.size ? `?${params}` : "";

  useEffect(() => setOpen(false), [pathname]);

  function rememberLanguage(language: Lang) {
    try {
      localStorage.setItem(LANGUAGE_KEY, language);
    } catch {
      // The localized URL works without browser storage.
    }
    setOpen(false);
  }

  const languageLinks = (
    <div className="language-links" role="group" aria-label={labels.language}>
      {LANGS.map((language) => (
        <Link
          key={language.id}
          to={localePath(language.id, stripLang(pathname) + query + hash)}
          onClick={() => rememberLanguage(language.id)}
          className="lang-switch"
          lang={HTML_LANGUAGE[language.id]}
          hrefLang={HTML_LANGUAGE[language.id]}
          title={language.label}
          aria-label={language.label}
          aria-current={language.id === lang ? "true" : undefined}
        >
          {language.short}
        </Link>
      ))}
    </div>
  );

  return (
    <header className="nav">
      <div className="wrap nav-inner">
        <Link to={href("/")} className="brand" aria-label="Chorux">
          <Mark size={21} />
          <span className="brand-name">{SITE.name}</span>
        </Link>
        <nav className="nav-links" aria-label={labels.navigation}>
          {NAV.map(({ to }) => (
            <NavLink key={to} to={href(to)} className={({ isActive }) => `nav-link${isActive ? " active" : ""}`}>
              {t.nav[to.slice(1) as keyof typeof t.nav]}
            </NavLink>
          ))}
        </nav>
        <div className="nav-right">
          <a className="stars" href={SITE.repoUrl} data-state={stars.kind} title={starTitle} aria-label={count === undefined ? starTitle : `${starTitle} · ${count}`}>
            <Github size={14} strokeWidth={1.7} aria-hidden="true" />
            {count === undefined ? <span>GitHub</span> : <><Star size={12} aria-hidden="true" /><b>{count.toLocaleString(HTML_LANGUAGE[lang])}</b></>}
          </a>
          {languageLinks}
          <Link className="btn btn-primary btn-sm nav-install" to={href("/docs/install")}>
            {t.nav.download} <ArrowUpRight size={13} strokeWidth={2} />
          </Link>
        </div>
        <button className="nav-burger" onClick={() => setOpen(!open)} aria-label={open ? labels.close : labels.open} aria-expanded={open}>
          {open ? <X size={16} /> : <Menu size={16} />}
        </button>
      </div>
      {open && (
        <nav className="mobile-menu" aria-label={labels.navigation}>
          {NAV.map(({ to }) => <Link key={to} to={href(to)}>{t.nav[to.slice(1) as keyof typeof t.nav]}</Link>)}
          <Link to={href("/docs/install")}>{t.nav.download}</Link>
          <a href={SITE.repoUrl}>GitHub{count === undefined ? "" : ` · ${count}`}</a>
          {languageLinks}
        </nav>
      )}
    </header>
  );
}
