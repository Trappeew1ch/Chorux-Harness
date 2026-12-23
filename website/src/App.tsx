import { useEffect } from "react";
import { Routes, Route, useLocation, useNavigate } from "react-router-dom";
import { I18nProvider } from "./i18n/I18n";
import { HTML_LANGUAGE, landingLanguage, LANGUAGE_KEY, localePath, pathLanguage } from "./i18n/locale";
import { LANGS } from "./i18n/strings";
import { pageMetadata } from "./data/seo";
import { Nav } from "./components/Nav";
import { ReleaseBanner } from "./components/ReleaseBanner";
import { Footer } from "./components/Footer";
import { Home } from "./pages/Home";
import { Docs } from "./pages/Docs";
import { Providers } from "./pages/Providers";
import { Ultracode } from "./pages/Ultracode";
import { Roadmap } from "./pages/Roadmap";
import { Changelog } from "./pages/Changelog";
import { About } from "./pages/About";
import { ProjectZh } from "./pages/Project.zh";

export function App() {
  const { pathname, hash, search } = useLocation();
  const navigate = useNavigate();
  const lang = pathLanguage(pathname) ?? "en";

  useEffect(() => {
    if (pathLanguage(pathname)) return;
    let choice: string | null = null;
    try {
      choice = localStorage.getItem(LANGUAGE_KEY);
    } catch {
      // Browser preferences remain available in private browsing.
    }
    const language = landingLanguage(search, document.referrer, choice, navigator.languages ?? [navigator.language]);
    const params = new URLSearchParams(search);
    params.delete("lang");
    navigate(localePath(language, pathname + (params.size ? `?${params}` : "") + hash), { replace: true });
  }, [pathname, hash, search, navigate]);

  useEffect(() => {
    const meta = pageMetadata(pathname);
    document.documentElement.lang = meta.language;
    document.title = meta.title;
    const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (description) description.content = meta.description;
    document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.setAttribute("href", meta.url);
    for (const alternate of meta.alternates) {
      document.querySelector<HTMLLinkElement>(`link[rel="alternate"][hreflang="${alternate.lang}"]`)?.setAttribute("href", alternate.url);
    }
  }, [pathname]);

  useEffect(() => {
    if (!hash) {
      window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    try {
      document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ behavior: "instant" });
    } catch {
      // Malformed hash.
    }
  }, [hash, pathname]);

  return (
    <I18nProvider lang={lang}>
      <div className="shell" lang={HTML_LANGUAGE[lang]}>
        <ReleaseBanner />
        <Nav />
        <main>
          <Routes>
            <Route path="/" element={<Home />} />
            {["", ...LANGS.map(({ id }) => `/${id}`)].map((prefix) => (
              <Route key={prefix} path={prefix || "/"}>
                <Route index element={<Home />} />
                <Route path="docs" element={<Docs />} />
                <Route path="docs/:slug" element={<Docs />} />
                <Route path="providers" element={lang === "zh" ? <ProjectZh page="providers" /> : <Providers />} />
                <Route path="ultracode" element={lang === "zh" ? <ProjectZh page="ultracode" /> : <Ultracode />} />
                <Route path="roadmap" element={lang === "zh" ? <ProjectZh page="roadmap" /> : <Roadmap />} />
                <Route path="changelog" element={lang === "zh" ? <ProjectZh page="changelog" /> : <Changelog />} />
                <Route path="about" element={lang === "zh" ? <ProjectZh page="about" /> : <About />} />
              </Route>
            ))}
            <Route path="*" element={<Home />} />
          </Routes>
        </main>
        <Footer />
      </div>
    </I18nProvider>
  );
}
