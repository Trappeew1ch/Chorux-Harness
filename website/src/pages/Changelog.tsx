import { useMemo, useState } from "react";
import { ArrowUpRight, Search, Sparkles, Tag, X } from "lucide-react";
import { CHANGELOG, SITE } from "../data/site";
import { CHANGELOG_RU } from "../data/site.ru";
import { useI18n } from "../i18n/I18n";

const COPY = {
  en: {
    eyebrow: "Release timeline",
    title: "Changelog",
    lede: "Every release of Chorux — from core engine speedups and provider wiring to the Bots agent workspace.",
    releases: "All GitHub Releases",
    searchPlaceholder: "Filter changes (e.g. Gemini, Bots, LSP, select)…",
    latest: "Latest",
    viewRelease: "Release details",
    empty: "No matching changelog entries.",
    clear: "Clear filter",
  },
  ru: {
    eyebrow: "Хронология релизов",
    title: "История изменений",
    lede: "Все обновления Chorux — от ускорения движка и нативных провайдеров до команды ботов и интерфейса.",
    releases: "Все релизы на GitHub",
    searchPlaceholder: "Фильтр по изменениям (например: Gemini, боты, LSP)…",
    latest: "Актуальный",
    viewRelease: "Страница релиза",
    empty: "По этому запросу ничего не найдено.",
    clear: "Сбросить",
  },
};

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2
      ? <code className="log-item-code" key={idx}>{part.slice(1, -1)}</code>
      : part,
  );
}

function renderItemText(text: string) {
  const colonIdx = text.indexOf(": ");
  if (colonIdx > 0 && colonIdx <= 68) {
    return (
      <span className="log-item-content">
        <strong className="log-item-lead">{renderInlineCode(text.slice(0, colonIdx))}</strong>
        <span className="log-item-sep"> — </span>
        <span>{renderInlineCode(text.slice(colonIdx + 2))}</span>
      </span>
    );
  }
  return <span className="log-item-content">{renderInlineCode(text)}</span>;
}

export function Changelog() {
  const { ru } = useI18n();
  const c = COPY[ru ? "ru" : "en"];
  const entries = ru ? CHANGELOG_RU : CHANGELOG;
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries
      .map((entry) => {
        const hayMeta = `${entry.version} ${entry.tag} ${entry.title ?? ""} ${(entry.highlights ?? []).join(" ")}`.toLowerCase();
        if (hayMeta.includes(q)) return entry;
        const items = entry.items.filter((item) => item.toLowerCase().includes(q));
        return items.length ? { ...entry, items } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  }, [entries, query]);

  return (
    <>
      <section className="section tight">
        <div className="wrap">
          <div className="log-hero">
            <div className="log-hero-top">
              <div>
                <span className="eyebrow">{c.eyebrow}</span>
                <h1 className="display" style={{ marginTop: 10 }}>{c.title}</h1>
                <p className="lede" style={{ marginTop: 12 }}>{c.lede}</p>
              </div>
              <a className="btn ghost log-gh-btn" href={SITE.releasesUrl} target="_blank" rel="noreferrer">
                <Tag size={14} /> {c.releases} <ArrowUpRight size={14} />
              </a>
            </div>

            <div className="log-toolbar">
              <div className="log-pills" aria-label="Jump to version">
                {entries.map((entry, idx) => (
                  <a
                    key={entry.version}
                    href={`#v${entry.version}`}
                    className={`log-pill${idx === 0 ? " current" : ""}`}
                  >
                    v{entry.version}
                  </a>
                ))}
              </div>
              <label className="log-search">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={c.searchPlaceholder}
                  aria-label={c.searchPlaceholder}
                />
                {query && (
                  <button type="button" className="log-search-clear" onClick={() => setQuery("")} aria-label={c.clear}>
                    <X size={13} />
                  </button>
                )}
              </label>
            </div>
          </div>
        </div>
      </section>

      <section className="section tight" style={{ paddingTop: 12 }}>
        <div className="wrap">
          {filtered.length === 0 ? (
            <div className="log-empty">
              <p>{c.empty}</p>
              <button type="button" className="btn ghost" onClick={() => setQuery("")}>{c.clear}</button>
            </div>
          ) : (
            <div className="log log-timeline">
              {filtered.map((entry, idx) => {
                const isLatest = entry.version === entries[0]?.version && idx === 0 && !query.trim();
                const releaseHref = entry.version.startsWith("0.2.")
                  ? `${SITE.releasesUrl}/tag/bots-beta-${entry.version}`
                  : `${SITE.releasesUrl}/tag/v${entry.version}`;
                return (
                  <article
                    className={`log-entry${isLatest ? " featured" : ""}`}
                    id={`v${entry.version}`}
                    key={entry.version}
                  >
                    <div className="log-side">
                      <span className={`log-dot${isLatest ? " active" : ""}`} aria-hidden="true" />
                      <div className="log-ver-row">
                        <span className="log-ver">v{entry.version}</span>
                        {isLatest && (
                          <span className="log-latest-badge">
                            <Sparkles size={10} /> {c.latest}
                          </span>
                        )}
                      </div>
                      <span className="log-date">{entry.date}</span>
                      <span className="road-badge next" style={{ width: "fit-content", marginTop: 2 }}>
                        {entry.tag}
                      </span>
                      <a className="log-rel-link" href={releaseHref} target="_blank" rel="noreferrer">
                        {c.viewRelease} <ArrowUpRight size={11} />
                      </a>
                    </div>
                    <div className="log-body">
                      {entry.title && <h2 className="log-title">{entry.title}</h2>}
                      {entry.highlights && entry.highlights.length > 0 && (
                        <div className="log-highlights">
                          {entry.highlights.map((chip) => (
                            <span className="log-chip" key={chip}>{chip}</span>
                          ))}
                        </div>
                      )}
                      <ul>
                        {entry.items.map((item) => (
                          <li key={item}>{renderItemText(item)}</li>
                        ))}
                      </ul>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
